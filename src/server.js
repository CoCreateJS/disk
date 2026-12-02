import { createLeafLogs } from './log.js'
import { access, open, mkdir, readFile, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createStorage, artifactPath } from './core.js'
import { createPersistence } from './persistence.js'
import { createBucketTarget } from './bucket.js'

export { createStorage } from './core.js'
export { createPersistence } from './persistence.js'
export { createBucketTarget } from './bucket.js'

let temporaryId = 0

/** Initialize Disk. Optional `onIO` receives start/complete events for filesystem calls; observer errors are ignored. */
export async function init(options = {}) {
    const root = resolve(options.directory ?? resolve(homedir(), '.cocreate', 'db'))
    const onIO = typeof options.onIO === 'function' ? options.onIO : undefined
    const emitIO = event => { try { onIO?.(event) } catch {} }
    let persistence
    await mkdir(root, { recursive: true })
    const directories = new Map([[root, Promise.resolve()]])

    function ensureDirectory(path) {
        let pending = directories.get(path)
        if (!pending) {
            pending = mkdir(path, { recursive: true })
            directories.set(path, pending)
            pending.catch(() => { if (directories.get(path) === pending) directories.delete(path) })
        }
        return pending
    }

    async function performDisk(request, path) {
        const { operation, data } = request
        if (operation === 'clear') {
            await rm(root, { recursive: true, force: true })
            await mkdir(root, { recursive: true })
            directories.clear()
            directories.set(root, Promise.resolve())
            return true
        }

        if (operation === 'list') {
            const directory = path ?? root
            try { return await readdir(directory) }
            catch (error) { if (error.code === 'ENOENT') return []; throw error }
        }

        const file = path
        if (operation === 'read') return await readFile(file, 'utf8')
        if (operation === 'write') {
            await ensureDirectory(dirname(file))
            const temporary = `${file}.${process.pid}.${temporaryId++}.tmp`
            let renamed = false
            try {
                await writeFile(temporary, data)
                await rename(temporary, file)
                renamed = true
            } finally {
                if (!renamed) await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error })
            }
            return true
        }
        if (operation === 'delete') {
            await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error })
            return true
        }
        try { await access(file); return true }
        catch (error) { if (error.code === 'ENOENT') return false; throw error }
    }

    async function accessDisk(request, path) {
        const started = performance.now()
        let value, failure
        emitIO({ phase: 'start', operation: request.operation, kind: request.kind, path })
        try {
            value = await performDisk(request, path)
            if (value && ['write', 'delete'].includes(request.operation) &&
                ['config', 'branch', 'leaf'].includes(request.kind)) {
                try { persistence?.onDiskComplete(request) } catch {}
            }
            return value
        }
        catch (error) { failure = error; throw error }
        finally {
            let bytes = 0
            const data = request.data
            if (typeof data === 'string') bytes = Buffer.byteLength(data)
            else if (ArrayBuffer.isView(data) || data instanceof ArrayBuffer) bytes = data.byteLength
            else if (typeof value === 'string') bytes = Buffer.byteLength(value)
            emitIO({ phase: 'complete', operation: request.operation, kind: request.kind, path,
                elapsedMs: performance.now() - started, bytes, success: !failure,
                ...(failure ? { errorCode: failure.code ?? failure.name ?? 'Error' } : {}) })
        }
    }

    function resolvePath(request) {
        const path = artifactPath(request)
        if (path === undefined) return undefined
        const base = request.kind === 'file' || request.kind === 'directory' ? root : resolve(request.path ?? root)
        return join(base, path)
    }
    const logs = createLeafLogs(accessDisk, resolvePath, async (path, position, length) => {
        const started = performance.now()
        let failure
        let file
        emitIO({ phase: 'start', operation: 'readRange', kind: 'leaf', path, position })
        try {
            file = await open(path, 'r')
            const data = Buffer.alloc(length)
            let read = 0
            while (read < length) {
                const { bytesRead } = await file.read(data, read, length - read, position + read)
                if (!bytesRead) throw new Error('Incomplete leaf log record')
                read += bytesRead
            }
            return data.toString('utf8')
        } catch (error) {
            failure = error
            throw error
        } finally {
            await file?.close()
            emitIO({ phase: 'complete', operation: 'readRange', kind: 'leaf', path, position, elapsedMs: performance.now() - started,
                bytes: failure ? 0 : length, success: !failure,
                ...(failure ? { errorCode: failure.code ?? failure.name ?? 'Error' } : {}) })
        }
    })
    const disk = createStorage(accessDisk, { ...options, resolvePath, logs })
    const bucketOptions = options.bucket ?? options.buckets ?? options.bucketTargets
    if (bucketOptions === undefined || bucketOptions === false) return disk
    persistence = createPersistence(disk, bucketOptions)
    return persistence
}

export default { init, createPersistence, createBucketTarget }
