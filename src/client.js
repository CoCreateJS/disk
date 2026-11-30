import { createLeafLogs } from './log.js'
import { isMissingDiskError, pathSegments, createStorage, artifactPath } from './core.js'

export { createStorage } from './core.js'

/** Initialize an isolated browser disk backed by the Origin Private File System. */
export async function init(options = {}) {
    const storage = globalThis.navigator?.storage
    if (typeof storage?.getDirectory !== 'function') throw new Error('OPFS is unavailable; Disk requires a secure browser context with Origin Private File System support')
    const root = await storage.getDirectory()
    const basePath = pathSegments(options.directory ?? 'CoCreateDB').join('/')
    const directories = new Map([['', Promise.resolve(root)]])

    function directoryFor(parts, create = false) {
        let parent = directories.get('')
        let key = ''
        for (const part of parts) {
            key = key ? `${key}/${part}` : part
            let current = directories.get(key)
            if (!current) {
                const directoryKey = key
                current = parent.then(directory => directory.getDirectoryHandle(part, { create }))
                directories.set(key, current)
                current.catch(() => { if (directories.get(directoryKey) === current) directories.delete(directoryKey) })
            }
            parent = current
        }
        return parent
    }

    await directoryFor(basePath.split('/'), true)

    async function accessDisk(request, path) {
        const { operation, data } = request
        const parts = path ? path.split('/') : []
        if (operation === 'clear') {
            const base = await directoryFor(basePath.split('/'), true)
            for await (const [name] of base.entries()) await base.removeEntry(name, { recursive: true })
            directories.clear()
            directories.set('', Promise.resolve(root))
            return true
        }

        if (operation === 'list') {
            let directory
            try { directory = await directoryFor(parts) }
            catch (error) { if (isMissingDiskError(error)) return []; throw error }
            const names = []
            for await (const [name] of directory.entries()) names.push(name)
            return names
        }

        if (!parts.length) throw new Error(`Disk ${operation} requires a file path`)
        const filename = parts.pop()
        let directory
        try { directory = await directoryFor(parts, operation === 'write') }
        catch (error) {
            if (isMissingDiskError(error) && (operation === 'has' || operation === 'delete')) return operation === 'has' ? false : true
            throw error
        }
        if (operation === 'read') return await (await (await directory.getFileHandle(filename)).getFile()).text()
        if (operation === 'write') {
            const handle = await directory.getFileHandle(filename, { create: true })
            const writable = await handle.createWritable()
            try { await writable.write(data); await writable.close() }
            catch (error) { try { await writable.abort?.() } catch {}; throw error }
            return true
        }
        if (operation === 'delete') {
            await directory.removeEntry(filename).catch(error => { if (!isMissingDiskError(error)) throw error })
            return true
        }
        try { await directory.getFileHandle(filename); return true }
        catch (error) { if (isMissingDiskError(error)) return false; throw error }
    }

    function resolvePath(request) {
        const path = artifactPath(request)
        if (path === undefined) return undefined
        const base = request.kind === 'file' || request.kind === 'directory' ? basePath : request.path ?? basePath
        return [...pathSegments(base), ...(path ? path.split('/') : [])].join('/')
    }
    const logs = createLeafLogs(accessDisk, resolvePath, async (path, position, length) => {
        const parts = path.split('/'), filename = parts.pop()
        const directory = await directoryFor(parts)
        const file = await (await directory.getFileHandle(filename)).getFile()
        return await file.slice(position, position + length).text()
    })
    return createStorage(accessDisk, { ...options, resolvePath, logs })
}

export default { init }
