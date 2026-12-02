import { storagePath } from './core.js'
import { createBucketTarget } from './bucket.js'

const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds))
const missing = error => error?.code === 'ENOENT' || error?.code === 'NotFound' || error?.name === 'NotFoundError'
const cloneRequest = request => ({ ...request, data: request.data })

/** Add a delayed, multi-target Bucket stage after local Disk persistence. */
export function createPersistence(disk, options = {}) {
    const directTarget = options && typeof options === 'object' && !Array.isArray(options) &&
        (options.url || options.endpoint || options.bucket)
    const config = Array.isArray(options) || typeof options === 'function' || typeof options === 'string'
        ? { targets: Array.isArray(options) ? options : [options] }
        : directTarget ? { ...options, targets: [options] }
        : options
    const source = config.targets ?? config.targetsByOrganization ?? []
    const debounceMs = config.debounceMs ?? 2_000
    const retryMs = config.retryMs ?? 3_000
    const concurrency = config.concurrency ?? 4
    if (config.onError !== undefined && typeof config.onError !== 'function') throw new TypeError('Bucket onError must be a function')
    if (!Number.isInteger(debounceMs) || debounceMs < 0) throw new TypeError('Bucket debounceMs must be a non-negative integer')
    if (!Number.isInteger(retryMs) || retryMs < 1) throw new TypeError('Bucket retryMs must be a positive integer')
    if (!Number.isInteger(concurrency) || concurrency < 1) throw new TypeError('Bucket concurrency must be a positive integer')

    const versions = new Map()
    const pending = new Map()
    const inFlight = new Map()
    const clients = new Map()
    let active = 0
    let timer
    let wake

    function keyFor(request) { return storagePath(request) }
    function nextVersion(key) {
        const version = (versions.get(key) ?? 0) + 1
        versions.set(key, version)
        return version
    }
    function targetsFor(request) {
        if (typeof source === 'function') return source(request)
        if (Array.isArray(source)) return source
        if (source && typeof source === 'object')
            return source[request.organization_id] ?? source.default ?? []
        return []
    }
    function clientFor(target) {
        const id = typeof target === 'string' ? target : target.id ?? JSON.stringify({
            url: target.url, endpoint: target.endpoint, bucket: target.bucket,
            prefix: target.prefix, region: target.region,
            forcePathStyle: target.forcePathStyle
        })
        let client = clients.get(id)
        if (!client) { client = createBucketTarget(target); clients.set(id, client) }
        return client
    }
    function notify() { wake?.(); wake = undefined }
    function schedule(waitMs = debounceMs) {
        if (timer) clearTimeout(timer)
        timer = setTimeout(() => { timer = undefined; pump() }, waitMs)
    }

    function onDiskComplete(request) {
        if (!request || request.bucketCache || !['write', 'delete'].includes(request.operation) ||
            !['config', 'branch', 'leaf'].includes(request.kind)) return
        const key = keyFor(request)
        const version = request.persistenceGeneration ?? versions.get(key) ?? nextVersion(key)
        if (version !== versions.get(key)) return
        const current = pending.get(key)
        if (current?.version === version) {
            current.request = cloneRequest(request)
            current.readyAt = Date.now() + debounceMs
        } else {
            pending.set(key, { key, request: cloneRequest(request), version, readyAt: Date.now() + debounceMs, targets: undefined, completedTargets: new Set() })
        }
        schedule(debounceMs)
        notify()
    }

    async function localFirst(request) {
        let local
        try { local = await disk.execute(request) }
        catch (error) { if (!missing(error)) throw error }
        if (request.operation === 'read' && local !== undefined) return local
        if (request.operation === 'has' && local) return true
        if (request.operation === 'list' && local?.length) return local
        const targets = await targetsFor(request)
        if (!Array.isArray(targets)) throw new TypeError('Bucket target resolver must return an array')
        if (request.operation === 'has') {
            for (const target of targets) if (await clientFor(target).has(keyFor(request))) return true
            return false
        }
        if (request.operation === 'list') {
            for (const target of targets) {
                const keys = await clientFor(target).list(keyFor(request))
                if (keys.length) return keys.filter(key => key && !key.includes('/'))
            }
            return []
        }
        for (const target of targets) {
            const value = await clientFor(target).read(keyFor(request))
            if (value === undefined) continue
            const cached = { ...request, operation: 'write', data: value, bucketCache: true }
            disk.execute(cached)
            return value
        }
        return undefined
    }

    async function dispatch(item) {
        if (item.version !== versions.get(item.key)) return
        if (!item.targets) {
            const targets = await targetsFor(item.request)
            if (!Array.isArray(targets)) throw new TypeError('Bucket target resolver must return an array')
            item.targets = targets.map(target => clientFor(target))
        }
        if (!item.targets.length) return
        let data
        if (item.request.operation === 'write') {
            data = await disk.execute({ ...item.request, operation: 'read' })
            if (data === undefined) throw new Error(`Local Disk copy missing before Bucket write: ${item.key}`)
        }
        const pendingTargets = item.targets.filter(target => !item.completedTargets.has(target.id))
        const results = await Promise.allSettled(pendingTargets.map(target => item.request.operation === 'delete'
            ? target.delete(item.key)
            : target.write(item.key, data)))
        if (item.version !== versions.get(item.key)) return
        const failed = []
        results.forEach((result, index) => {
            if (result.status === 'fulfilled') item.completedTargets.add(pendingTargets[index].id)
            else failed.push({ target: pendingTargets[index], error: result.reason })
        })
        if (failed.length) {
            for (const failure of failed) config.onError?.(failure.error, { request: item.request, target: failure.target.id })
            item.targets = failed.map(failure => failure.target)
            item.readyAt = Date.now() + retryMs
            pending.set(item.key, item)
        } else pending.delete(item.key)
    }

    function pump() {
        if (active >= concurrency) return
        const now = Date.now()
        for (const [key, item] of pending) {
            if (active >= concurrency) break
            if (inFlight.has(key) || item.readyAt > now) continue
            pending.delete(key)
            inFlight.set(key, item)
            active++
            dispatch(item).catch(error => {
                if (item.version === versions.get(key)) {
                    config.onError?.(error, { request: item.request })
                    item.readyAt = Date.now() + retryMs
                    pending.set(key, item)
                }
            }).finally(() => {
                inFlight.delete(key)
                active--
                notify()
                if (pending.size) schedule(Math.max(0, Math.min(...[...pending.values()].map(value => value.readyAt)) - Date.now()))
            })
        }
    }

    async function execute(request = {}) {
        if (request.operation === 'read' || request.operation === 'has' || request.operation === 'list') return await localFirst(request)
        const key = request.operation === 'cancel' ? keyFor(request) :
            ['write', 'delete'].includes(request.operation) ? keyFor(request) : undefined
        if (request.operation === 'cancel') {
            nextVersion(key)
            pending.delete(key)
            notify()
            return await disk.execute(request)
        }
        if (key && ['write', 'delete'].includes(request.operation)) {
            const persistenceGeneration = nextVersion(key)
            pending.delete(key)
            const localRequest = { ...request, persistenceGeneration }
            notify()
            return await disk.execute(localRequest)
        }
        return await disk.execute(request)
    }

    async function idle() {
        await disk.idle?.()
        while (pending.size || inFlight.size) {
            if (!timer && pending.size) {
                const readyAt = Math.min(...[...pending.values()].map(item => item.readyAt))
                schedule(Math.max(0, readyAt - Date.now()))
            }
            await new Promise(resolve => { wake = resolve })
        }
    }

    return {
        queue: disk.queue,
        errors: disk.errors,
        bucketQueue: pending,
        execute,
        idle,
        onDiskComplete,
        get bucketStatus() {
            return { pending: pending.size, inFlight: inFlight.size, active,
                byOrganization: [...pending.values()].reduce((counts, item) => {
                    const id = item.request.organization_id ?? 'default'
                    counts[id] = (counts[id] ?? 0) + 1
                    return counts
                }, Object.create(null)) }
        }
    }
}

export default { createPersistence }
