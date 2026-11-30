const fileKinds = new Set(['file', 'leaf', 'branch', 'config'])
const operations = new Set(['read', 'write', 'delete', 'has', 'list', 'clear', 'cancel', 'harvest'])

/** Validate the shared request contract and return its validated relative path. */
export function validateRequest({ operation, kind, path, uuid, organization_id } = {}) {
    if (!operations.has(operation)) throw new Error(`Unsupported disk operation: ${operation}`)

    const directoryOperation = operation === 'list' || operation === 'clear'
    const expectedKind = directoryOperation ? 'directory' : 'file'
    if (directoryOperation ? kind !== expectedKind : !fileKinds.has(kind)) throw new Error(`Disk ${operation} requires kind "${expectedKind}"`)
    if (operation === 'clear') return undefined
    if (directoryOperation || kind === 'file') return relativePath(path, operation === 'list')
    const organization = organization_id === undefined ? '' : `${encodeComponent(organization_id)}/`
    if (kind === 'config') return `${organization}config.json`
    if (typeof uuid !== 'string' || !uuid) throw new TypeError(`Disk ${kind} requires uuid`)
    const id = kind === 'leaf' ? encodeUuid(uuid) : encodeComponent(uuid)
    return `${organization}${kind}/${id}.json`
}

/** Filesystem layout; logical resources always carry their primary owner. */
export function artifactPath(request) {
    const path = validateRequest(request)
    if (request.kind !== 'leaf' && request.kind !== 'branch') return path
    if (typeof request.primary !== 'string' || !request.primary) throw new TypeError('Disk leaf and branch requests require primary')
    const organization = request.organization_id === undefined ? '' : `${encodeComponent(request.organization_id)}/`
    const primary = `${organization}${encodeComponent(request.primary)}/`
    if (request.kind === 'branch' && request.uuid === request.primary) return `${primary}root.json`
    return primary + path.slice(organization.length)
}

const encodeComponent = value => encodeURIComponent(value).replaceAll('.', '%2E')
const encodeUuid = value => typeof Buffer === 'function' ? Buffer.from(value).toString('hex') : Array.from(new TextEncoder().encode(value), byte => byte.toString(16).padStart(2, '0')).join('')

/** Configured storage scope plus the adapter-owned artifact address. */
export function storagePath(request) {
    const path = validateRequest(request)
    if (request.kind === 'file' || request.kind === 'directory' || !request.path) return path
    if (typeof request.path !== 'string') throw new TypeError('Disk storage path must be a string')
    return `${request.path.replace(/\/+$/, '')}/${path}`
}

/** Validate the shared relative-path contract without allocating path segments. */
export function relativePath(value, allowEmpty = false) {
    if (allowEmpty && value === undefined) return ''
    if (typeof value !== 'string' || !value || /^[\\/]/.test(value) || /^[A-Za-z]:[\\/]/.test(value)) throw new Error('Disk path must be a non-empty relative path')
    if (value.includes('\\') || /(^|\/)\.{1,2}(?:\/|$)/.test(value)) throw new Error('Disk path must stay inside its configured directory')
    return value
}

/** Split a validated relative path for APIs that accept path components. */
export function pathSegments(value) { return relativePath(value).split('/').filter(Boolean) }

export const isMissingDiskError = error => error?.code === 'ENOENT' || error?.name === 'NotFoundError'

/** Adapter-owned write queue. Mutations return after insertion, never after I/O. */
export function createStorage(access, { concurrency = 16, onError = console.error, resolvePath = storagePath, logs } = {}) {
    if (!Number.isInteger(concurrency) || concurrency < 1) throw new TypeError('Disk concurrency must be a positive integer')
    const queue = Object.create(null), pending = new Map(), running = new Map(), failed = new Map()
    const leaves = new Map(), materializations = new Map(), materializing = new Set(), logFailures = new Map(), harvesting = new Map(), changes = new Set()
    const errors = new Map(), readers = new Map(), waiters = new Set(), afterClear = new Map()
    let active = 0, activePriority = 0, scheduled = false, clearing
    const defer = globalThis.setImmediate ?? (callback => setTimeout(callback, 0))
    const bucket = kind => kind === 'leaf' ? 'leaves' : kind === 'branch' ? 'branches' : 'roots'
    const latest = path => afterClear.get(path) ?? pending.get(path) ?? leaves.get(path) ?? running.get(path) ?? failed.get(path)
    const changed = path => { const reader = readers.get(path); if (reader) reader.version++ }

    function publish(job) {
        const group = queue[job.group] ??= { leaves: Object.create(null), branches: Object.create(null), roots: Object.create(null) }
        if (!Object.hasOwn(group, 'size')) Object.defineProperty(group, 'size', { value: 0, writable: true })
        if (!Object.hasOwn(group[job.bucket], job.id)) group.size++
        group[job.bucket][job.id] = job.request
    }
    function release(job) {
        const next = latest(job.path)
        if (next?.group === job.group) { publish(next); return }
        const group = queue[job.group]
        if (group && Object.hasOwn(group[job.bucket], job.id)) {
            delete group[job.bucket][job.id]
            if (!--group.size) delete queue[job.group]
        }
        if (next) publish(next)
    }
    const queued = path => pending.get(path) ?? leaves.get(path)
    const groupKey = request => resolvePath({ ...request, operation: 'read', kind: 'branch', uuid: request.primary })
    const wait = () => new Promise(resolve => changes.add(resolve))
    function notify() { for (const resolve of changes) resolve(); changes.clear() }
    function settled() {
        notify()
        if (pending.size || leaves.size || materializations.size || harvesting.size || active) return
        for (const waiter of waiters) errors.size ? waiter.reject(errors.values().next().value) : waiter.resolve()
        waiters.clear()
    }
    // Optional host/test coordination. DB never calls this or awaits storage.
    function drain() {
        if (!pending.size && !leaves.size && !materializations.size && !harvesting.size && !active) return errors.size ? Promise.reject(errors.values().next().value) : Promise.resolve()
        return new Promise((resolve, reject) => waiters.add({ resolve, reject }))
    }
    function idle() { return clearing ? clearing.then(idle) : drain() }
    function schedule() {
        if (scheduled) return
        scheduled = true
        defer(() => { scheduled = false; pump() })
    }
    function start(job, source) {
        const { path } = job
        source.delete(path)
        running.set(path, job)
        active++
        if (job.request.kind !== 'leaf') activePriority++
        Promise.resolve().then(() => logs ? logs.write(job.request, path) : access(job.request, path)).then(() => {
            running.delete(path)
            release(job)
        }, error => {
            running.delete(path)
            if (!queued(path) && !afterClear.has(path)) { failed.set(path, job); errors.set(path, error) }
            release(job)
            onError(error, job.request)
        }).finally(() => { active--; if (job.request.kind !== 'leaf') activePriority--; settled(); schedule() })
    }
    function pump() {
        for (const [path, job] of pending) {
            if (active === concurrency) break
            if (!running.has(path)) start(job, pending)
        }
        // Finish in-flight leaves, but start no new leaves while priority work exists.
        if (pending.size || activePriority) return
        for (const [key, request] of materializations) {
            if (active === concurrency) break
            if (materializing.has(key)) continue
            materializing.add(key)
            const slots = concurrency - active
            active += slots
            logs.materialize(request, slots).then(done => {
                if (done) materializations.delete(key)
            }, error => {
                materializations.delete(key)
                logFailures.set(key, request)
                errors.set(`log:${key}`, error)
                for (const [path, job] of leaves) if (groupKey(job.request) === key) {
                    leaves.delete(path); failed.set(path, job); errors.set(path, error)
                }
                onError(error, request)
            }).finally(() => { materializing.delete(key); active -= slots; settled(); schedule() })
        }
        for (const [path, job] of leaves) {
            if (active === concurrency) break
            const key = logs && groupKey(job.request)
            if (!running.has(path) && !harvesting.has(key) && !materializations.has(key) && !logFailures.has(key)) start(job, leaves)
        }
    }
    async function harvest(request) {
        if (!logs) return
        const key = groupKey(request)
        if (harvesting.has(key)) return await harvesting.get(key)
        const matches = job => groupKey(job.request) === key
        const priority = job => job.request.kind !== 'leaf' && (matches(job) ||
            job.request.kind === 'config' && job.request.organization_id === request.organization_id && job.request.path === request.path)
        const task = Promise.resolve().then(async () => {
            // Existing log materialization and leaf writes finish before taking a snapshot.
            const busy = () => {
                if (materializations.has(key) || materializing.has(key)) return true
                for (const job of running.values()) if (matches(job) || priority(job)) return true
                for (const job of pending.values()) if (priority(job)) return true
                return false
            }
            while (busy() || active === concurrency) await wait()
            if (logFailures.has(key)) throw errors.get(`log:${key}`)
            for (const job of failed.values()) if (priority(job)) throw errors.get(job.path)
            const jobs = [], group = queue[request.primary]?.leaves
            for (const uuid in group) {
                const path = resolvePath(group[uuid])
                const job = leaves.get(path) ?? failed.get(path)
                if (job && matches(job)) jobs.push(job)
            }
            if (!jobs.length) return
            for (const job of jobs) {
                leaves.delete(job.path); failed.delete(job.path); errors.delete(job.path)
                running.set(job.path, job)
            }
            active++; activePriority++
            try { await logs.save(request, jobs) }
            catch (error) {
                for (const job of jobs) if (!queued(job.path)) { failed.set(job.path, job); errors.set(job.path, error) }
                throw error
            } finally {
                active--; activePriority--
                for (const job of jobs) { running.delete(job.path); release(job) }
            }
            materializations.set(key, request)
        }).finally(() => { harvesting.delete(key); settled(); schedule() })
        harvesting.set(key, task)
        return await task
    }
    async function read(request, path) {
        let reader = readers.get(path)
        if (!reader) readers.set(path, reader = { version: 0, count: 0 })
        reader.count++
        try {
            for (;;) {
                if (clearing) await clearing
                const queued = latest(path)?.request
                if (queued) {
                    if (request.operation === 'has') return queued.operation !== 'delete'
                    if (queued.operation === 'delete') return undefined
                    if (typeof queued.data === 'string') return queued.data
                    if (ArrayBuffer.isView(queued.data) || queued.data instanceof ArrayBuffer)
                        return new TextDecoder('utf-8', { ignoreBOM: true }).decode(queued.data)
                    // Streams/Blobs are owned by the writer, not consumed twice.
                    await idle()
                    continue
                }
                const version = reader.version
                let value, error
                try { value = await (logs ? logs.read(request, path) : access(request, path)) } catch (cause) { error = cause }
                // A write/delete may have been accepted AND completed during the read.
                if (version !== reader.version) continue
                if (error) throw error
                if (logs && request.kind === 'leaf') {
                    const key = groupKey(request)
                    if (await logs.recover(request) && !materializations.has(key) && !logFailures.has(key)) {
                        materializations.set(key, request); schedule()
                    }
                }
                if (version !== reader.version) continue
                return value
            }
        } finally { if (!--reader.count) readers.delete(path) }
    }
    function execute(request = {}) {
        const path = resolvePath(request)
        if (request.operation === 'harvest') return clearing ? clearing.then(() => harvest(request)) : harvest(request)
        if (request.operation === 'clear') {
            if (clearing) return clearing.then(() => execute(request))
            for (const reader of readers.values()) reader.version++
            clearing = Promise.resolve().then(async () => { await drain(); const result = await access(request, path); logs?.clear(); return result }).finally(() => {
                clearing = undefined
                for (const [path, job] of afterClear) (job.request.kind === 'leaf' ? leaves : pending).set(path, job)
                afterClear.clear()
                schedule()
            })
            return clearing
        }
        if (request.operation === 'read' || request.operation === 'has') return read(request, path)
        if (request.operation === 'cancel') {
            const job = afterClear.get(path) ?? queued(path) ?? failed.get(path)
            afterClear.delete(path); pending.delete(path); leaves.delete(path); failed.delete(path); errors.delete(path)
            changed(path)
            if (job) release(job)
            settled()
            return { cancelled: !!job, inFlight: running.has(path) }
        }
        if (request.operation !== 'write' && request.operation !== 'delete') return access(request, path)
        const target = clearing ? afterClear : request.kind === 'leaf' ? leaves : pending
        const previous = target.get(path) ?? failed.get(path)
        const superseded = !!previous
        failed.delete(path); errors.delete(path)
        const job = { request, path, group: request.primary ?? path, bucket: bucket(request.kind), id: request.uuid ?? path }
        target.set(path, job)
        if (logs && request.kind === 'leaf') {
            const key = groupKey(request)
            if (logFailures.has(key)) { materializations.set(key, logFailures.get(key)); logFailures.delete(key); errors.delete(`log:${key}`) }
        }
        if (previous) release(previous)
        changed(path)
        publish(job)
        schedule()
        return { accepted: true, superseded }
    }
    return { execute, queue, errors, idle }
}
