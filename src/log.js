import { isMissingDiskError } from './core.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { ignoreBOM: true })

/** One length-indexed, temporary leaf snapshot per primary. Physical I/O stays in the provider. */
export function createLeafLogs(access, resolvePath, readRange) {
    const states = new Map()
    const address = request => resolvePath({ ...request, operation: 'read', kind: 'branch', uuid: request.primary }).replace(/root\.json$/, 'leaves.log')

    function index(text) {
        const newline = text.indexOf('\n')
        const entries = JSON.parse(text.slice(0, newline))
        let position = encoder.encode(text.slice(0, newline + 1)).length
        const leaves = new Map()
        for (const entry of entries) {
            leaves.set(entry.uuid, { ...entry, position })
            position += entry.length
        }
        return { leaves, remaining: [...leaves.values()], cursor: 0 }
    }

    async function load(request) {
        const path = address(request)
        let state = states.get(path)
        if (!state) {
            state = access({ operation: 'read', kind: 'file' }, path).then(index).catch(error => {
                if (isMissingDiskError(error)) return { leaves: new Map(), remaining: [], cursor: 0 }
                states.delete(path)
                throw error
            })
            states.set(path, state)
        }
        return { path, state: await state }
    }

    const logs = {
        async read(request, path) {
            if (request.kind !== 'leaf') return await access(request, path)
            const { path: logPath, state } = await load(request)
            const entry = state.leaves.get(request.uuid)
            if (!entry) return await access(request, path)
            if (request.operation === 'has') return entry.operation !== 'delete'
            if (entry.operation === 'delete') return undefined
            try { return await readRange(logPath, entry.position, entry.length) }
            catch (error) { if (isMissingDiskError(error)) return await access(request, path); throw error }
        },
        async save(request, jobs) {
            const entries = [], contents = [], replacements = new Set(jobs.map(job => job.request.uuid))
            const { path: previousPath, state: previous } = await load(request)
            if (previous.remaining.length) {
                const bytes = encoder.encode(await access({ operation: 'read', kind: 'file' }, previousPath))
                for (const entry of previous.leaves.values()) if (!replacements.has(entry.uuid)) {
                    entries.push({ uuid: entry.uuid, operation: entry.operation, length: entry.length,
                        ...(entry.persistenceGeneration === undefined ? {} : { persistenceGeneration: entry.persistenceGeneration }) })
                    contents.push(decoder.decode(bytes.subarray(entry.position, entry.position + entry.length)))
                }
            }
            for (const { request: leaf } of jobs) {
                const data = leaf.operation === 'delete' ? '' : typeof leaf.data === 'string' ? leaf.data
                    : ArrayBuffer.isView(leaf.data) || leaf.data instanceof ArrayBuffer ? decoder.decode(leaf.data)
                    : (() => { throw new TypeError('Harvest logs require serialized text or byte leaves') })()
                entries.push({ uuid: leaf.uuid, operation: leaf.operation, length: encoder.encode(data).length,
                    ...(leaf.persistenceGeneration === undefined ? {} : { persistenceGeneration: leaf.persistenceGeneration }) })
                contents.push(data)
            }
            const text = JSON.stringify(entries) + '\n' + contents.join('')
            const path = address(request)
            await access({ operation: 'write', kind: 'file', data: text }, path)
            states.set(path, Promise.resolve(index(text)))
        },
        // Bounded batches let newly queued branches take priority on the next turn.
        async materialize(request, batchSize = 1) {
            const { path, state } = await load(request)
            if (state.writing) return await state.writing
            state.writing = (async () => {
                const batch = state.remaining.slice(state.cursor, state.cursor + batchSize)
                const results = await Promise.allSettled(batch.map(async entry => {
                    const leaf = { ...request, kind: 'leaf', uuid: entry.uuid, operation: entry.operation,
                        ...(entry.persistenceGeneration === undefined ? {} : { persistenceGeneration: entry.persistenceGeneration }) }
                    if (entry.operation !== 'delete') leaf.data = await readRange(path, entry.position, entry.length)
                    await access(leaf, resolvePath(leaf))
                }))
                const failure = results.find(result => result.status === 'rejected')
                if (failure) throw failure.reason
                state.cursor += batch.length
                if (state.cursor < state.remaining.length) return false
                await access({ operation: 'delete', kind: 'file' }, path)
                states.set(path, Promise.resolve({ leaves: new Map(), remaining: [], cursor: 0 }))
                return true
            })()
            try { return await state.writing } finally { state.writing = undefined }
        },
        async write(request, path) {
            // A cold mutation must not leave an older restart log shadowing its file.
            if (request.kind === 'leaf' && await logs.recover(request))
                while (!await logs.materialize(request)) {}
            return await access(request, path)
        },
        async recover(request) {
            const { state } = await load(request)
            return state.remaining.length > 0
        },
        clear() { states.clear() }
    }
    return logs
}
