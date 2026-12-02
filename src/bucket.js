import { createHash, createHmac } from 'node:crypto'

const sha256 = value => createHash('sha256').update(value).digest('hex')
const hmac = (key, value, encoding) => createHmac('sha256', key).update(value).digest(encoding)
const encodePath = value => value.split('/').map(segment => encodeURIComponent(segment)
    .replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)).join('/')
const decodeXml = value => value.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")

function values(xml, tag) {
    return [...xml.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g'))].map(match => decodeXml(match[1]))
}

async function credentialsFor(target) {
    const configured = typeof target.credentials === 'function' ? await target.credentials() : target.credentials
    const credentials = configured ?? {
        accessKeyId: target.accessKeyId ?? process.env.AWS_ACCESS_KEY_ID,
        secretAccessKey: target.secretAccessKey ?? process.env.AWS_SECRET_ACCESS_KEY,
        sessionToken: target.sessionToken ?? process.env.AWS_SESSION_TOKEN
    }
    if (!credentials?.accessKeyId || !credentials?.secretAccessKey)
        throw new Error('Bucket target requires credentials or AWS credential environment variables')
    return credentials
}

function sign({ method, url, headers, body, region, credentials, now }) {
    const date = now.toISOString().replace(/[:-]|\.\d{3}/g, '')
    const day = date.slice(0, 8)
    const payloadHash = sha256(body ?? '')
    headers.set('host', url.host)
    headers.set('x-amz-date', date)
    headers.set('x-amz-content-sha256', payloadHash)
    if (credentials.sessionToken) headers.set('x-amz-security-token', credentials.sessionToken)
    const canonicalHeaders = [...headers.entries()].map(([key, value]) => [key.toLowerCase(), value.trim().replace(/\s+/g, ' ')]).sort(([a], [b]) => a.localeCompare(b))
    const signedHeaders = canonicalHeaders.map(([key]) => key).join(';')
    const headerBlock = canonicalHeaders.map(([key, value]) => `${key}:${value}\n`).join('')
    const query = [...url.searchParams.entries()].sort(([ak, av], [bk, bv]) => ak.localeCompare(bk) || av.localeCompare(bv))
        .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&')
    const canonical = [method, url.pathname, query, headerBlock, signedHeaders, payloadHash].join('\n')
    const scope = `${day}/${region}/s3/aws4_request`
    const toSign = ['AWS4-HMAC-SHA256', date, scope, sha256(canonical)].join('\n')
    const dateKey = hmac(`AWS4${credentials.secretAccessKey}`, day)
    const regionKey = hmac(dateKey, region)
    const serviceKey = hmac(regionKey, 's3')
    const signature = hmac(hmac(serviceKey, 'aws4_request'), toSign, 'hex')
    headers.set('authorization', `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`)
}

/** Create an S3-compatible object target. A target can be a bucket URL or endpoint/bucket pair. */
export function createBucketTarget(target = {}) {
    if (typeof target === 'string') target = { url: target }
    const region = target.region ?? 'us-east-1'
    const endpoint = target.url ?? target.endpoint
    if (typeof endpoint !== 'string' || !endpoint) throw new TypeError('Bucket target requires url or endpoint')
    const base = new URL(endpoint)
    if (target.bucket) {
        if (target.forcePathStyle ?? !!target.endpoint) base.pathname = `${base.pathname.replace(/\/$/, '')}/${encodeURIComponent(target.bucket)}/`
        else base.hostname = `${target.bucket}.${base.hostname}`
    }
    if (!base.pathname.endsWith('/')) base.pathname += '/'
    const prefix = (target.prefix ?? '').replace(/^\/+|\/+$/g, '')
    const fetch = target.fetch ?? globalThis.fetch
    if (typeof fetch !== 'function') throw new Error('Bucket targets require Node.js fetch support')

    function urlFor(key = '') {
        const url = new URL(base)
        const path = [prefix, key].filter(Boolean).join('/')
        url.pathname += encodePath(path)
        return url
    }

    async function request(method, key, body) {
        const url = urlFor(key)
        const headers = new Headers()
        if (body !== undefined) headers.set('content-type', 'application/octet-stream')
        if (target.signing !== false) sign({ method, url, headers, body, region, credentials: await credentialsFor(target), now: new Date() })
        const response = await fetch(url, { method, headers, body })
        if (response.ok) return response
        const text = await response.text()
        const error = new Error(`Bucket ${method} ${url.pathname} failed (${response.status}): ${text}`)
        error.status = response.status
        error.code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1]
        if (response.status === 404) error.code ??= 'NotFound'
        throw error
    }

    return {
        id: target.id ?? `${base.origin}${base.pathname}${prefix ? `|${prefix}` : ''}`,
        async write(key, data) { await request('PUT', key, data); return true },
        async read(key) {
            try { return await (await request('GET', key)).text() }
            catch (error) { if (error.status === 404 || error.code === 'NoSuchKey' || error.code === 'NotFound') return undefined; throw error }
        },
        async delete(key) {
            try { await request('DELETE', key); return true }
            catch (error) { if (error.status === 404 || error.code === 'NotFound') return true; throw error }
        },
        async has(key) {
            try { await request('HEAD', key); return true }
            catch (error) { if (error.status === 404 || error.code === 'NotFound') return false; throw error }
        },
        async list(prefixPath = '') {
            if (!target.bucket && !target.url) throw new Error('Bucket listing requires a bucket URL')
            const root = new URL(base)
            if (target.bucket && (target.forcePathStyle ?? !!target.endpoint)) root.pathname = root.pathname.slice(0, root.pathname.length - 1)
            else if (target.bucket) root.pathname = '/'
            const keys = []
            let token
            do {
                const url = new URL(root)
                url.searchParams.set('list-type', '2')
                url.searchParams.set('encoding-type', 'url')
                const requestedPrefix = [prefix, prefixPath].filter(Boolean).join('/').replace(/\/+$/, '')
                url.searchParams.set('prefix', requestedPrefix ? `${requestedPrefix}/` : '')
                url.searchParams.set('delimiter', '/')
                if (token) url.searchParams.set('continuation-token', token)
                const response = await requestUrl('GET', url)
                const xml = await response.text()
                const basePrefix = requestedPrefix ? `${requestedPrefix}/` : ''
                for (const key of values(xml, 'Key')) keys.push(decodeURIComponent(key).slice(basePrefix.length))
                for (const match of xml.matchAll(/<CommonPrefixes>([\s\S]*?)<\/CommonPrefixes>/g))
                    keys.push(decodeURIComponent(values(match[1], 'Prefix')[0] ?? '').slice(basePrefix ? basePrefix.length + 1 : 0).replace(/\/$/, ''))
                token = values(xml, 'NextContinuationToken')[0]
                if (values(xml, 'IsTruncated')[0] !== 'true') token = undefined
            } while (token)
            return keys
        }
    }

    async function requestUrl(method, url) {
        const headers = new Headers()
        if (target.signing !== false) sign({ method, url, headers, region, credentials: await credentialsFor(target), now: new Date() })
        const response = await fetch(url, { method, headers })
        if (response.ok) return response
        const text = await response.text()
        const error = new Error(`Bucket ${method} ${url.pathname} failed (${response.status}): ${text}`)
        error.status = response.status
        error.code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1]
        throw error
    }
}

export default { createBucketTarget }
