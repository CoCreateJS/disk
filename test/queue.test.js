import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Disk from '../src/server.js'
import { init as initBrowser } from '../src/client.js'
import { createStorage } from '../src/core.js'

const idle = disk => disk.idle()
const tick = () => new Promise(resolve => setImmediate(resolve))
const gate = () => {
    let release, start
    return { started: new Promise(resolve => { start = resolve }), wait: new Promise(resolve => { release = resolve }),
        start: () => start(), release: () => release() }
}
const write = (data, uuid = 'leaf', primary = 'table') => ({ operation: 'write', kind: 'leaf', primary, uuid, data })

test('pending versions coalesce in the adapter queue and drain automatically', async () => {
    const calls = []
    const disk = createStorage(async request => { calls.push(request); return true })
    const old = disk.execute(write('old')), latest = disk.execute(write('latest'))
    assert.equal(disk.queue.table.leaves.leaf.data, 'latest')
    assert.equal(disk.queue.table.size, 1)
    assert.equal(JSON.parse(JSON.stringify(disk.queue)).table.leaves.leaf.operation, 'write')
    assert.deepEqual(old, { accepted: true, superseded: false })
    assert.deepEqual(latest, { accepted: true, superseded: true })
    await idle(disk)
    assert.deepEqual(calls.map(call => call.data), ['latest'])
    assert.deepEqual(Object.keys(disk.queue), [])
})

test('cancel removes pending work without touching the existing file or an in-flight write', async () => {
    const hold = gate(), calls = []
    const disk = createStorage(async request => { calls.push(request); hold.start(); await hold.wait; return true })
    const first = disk.execute(write('first'))
    await hold.started
    const second = disk.execute(write('second'))
    const cancel = await disk.execute({ ...write(), operation: 'cancel' })
    assert.deepEqual(cancel, { cancelled: true, inFlight: true })
    assert.equal(disk.queue.table.leaves.leaf.data, 'first', 'in-flight work still protects the group')
    assert.deepEqual(await disk.execute({ ...write(), operation: 'cancel' }), { cancelled: false, inFlight: true })
    hold.release()
    await idle(disk)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].operation, 'write')
    assert.deepEqual(Object.keys(disk.queue), [])
})

test('later writes and deletes serialize behind an active write to the same file', async () => {
    const hold = gate(), calls = []
    const disk = createStorage(async request => {
        calls.push(request.operation === 'write' ? request.data : 'delete')
        if (calls.length === 1) { hold.start(); await hold.wait }
        return true
    })
    const first = disk.execute(write('first'))
    await hold.started
    const second = disk.execute(write('second'))
    const removed = disk.execute({ ...write(), operation: 'delete' })
    assert.deepEqual(removed, { accepted: true, superseded: true })
    assert.equal(disk.queue.table.leaves.leaf.operation, 'delete')
    hold.release()
    await idle(disk)
    assert.deepEqual(calls, ['first', 'delete'])
    assert.deepEqual(Object.keys(disk.queue), [])
})

test('one adapter bounds concurrency across primary groups', async () => {
    const hold = gate()
    let active = 0, peak = 0
    const disk = createStorage(async () => {
        active++; peak = Math.max(active, peak)
        if (active === 16) hold.start()
        await hold.wait
        active--
        return true
    })
    const tasks = Array.from({ length: 50 }, (_, i) => disk.execute(write('data', `leaf-${i}`, `table-${i}`)))
    await hold.started
    assert.equal(peak, 16)
    assert.equal(Object.keys(disk.queue).length, 50)
    hold.release()
    await idle(disk)
    assert.equal(peak, 16)
    assert.deepEqual(Object.keys(disk.queue), [])
})

test('failed requests are adapter-owned and can be replaced to retry', async () => {
    let calls = 0
    const errors = []
    const disk = createStorage(async () => { calls++; if (calls === 1) throw Error('write failure') }, { onError: error => errors.push(error) })
    assert.equal(disk.execute(write('data')).accepted, true)
    await assert.rejects(disk.idle(), /write failure/)
    await tick()
    assert.equal(calls, 1)
    assert.equal(disk.queue.table.leaves.leaf.data, 'data')
    assert.equal(errors.length, 1)
    disk.execute(write('retry'))
    await idle(disk)
    assert.equal(disk.errors.size, 0)
    assert.deepEqual(Object.keys(disk.queue), [])
})

test('filesystem adapter exposes queue/cancel, saves final bytes and orders clear before new writes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cocreate-disk-queue-'))
    try {
        const disk = await Disk.init({ directory })
        disk.execute(write('stored'))
        await idle(disk)
        const replacement = disk.execute(write('cancelled'))
        assert.deepEqual(await disk.execute({ ...write(), operation: 'cancel' }), { cancelled: true, inFlight: false })
        assert.equal(await disk.execute({ ...write(), operation: 'read' }), 'stored')
        const first = disk.execute(write('before clear'))
        const clear = disk.execute({ operation: 'clear', kind: 'directory' })
        const after = disk.execute(write('after clear'))
        await clear
        await idle(disk)
        assert.equal(await disk.execute({ ...write(), operation: 'read' }), 'after clear')
        disk.execute({ ...write(), operation: 'delete' })
        await idle(disk)
        assert.equal(await disk.execute({ ...write(), operation: 'has' }), false)
        assert.deepEqual(Object.keys(disk.queue), [])
        for (const path of ['../escape', '/absolute', 'dir/../../escape', 'C:\\escape'])
            assert.throws(() => disk.execute({ ...write(), kind: 'file', path }), /relative|inside/)
    } finally { await rm(directory, { recursive: true, force: true }) }
})

test('Disk derives singular artifact paths from configured scope and identities', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'disk-identities-'))
    try {
        const disk = await Disk.init({ directory: join(directory, 'default') })
        const scope = { path: directory, organization_id: 'org/one', primary: 'primary' }
        const leaf = { ...scope, operation: 'write', kind: 'leaf', uuid: 'item', data: '{"object":{"uuid":"item"}}' }
        disk.execute(leaf)
        disk.execute({ ...scope, operation: 'write', kind: 'branch', uuid: 'primary', data: '{"indexes":[]}' })
        disk.execute({ ...scope, operation: 'write', kind: 'branch', uuid: 'page', data: 'page' })
        disk.execute({ ...scope, operation: 'write', kind: 'config', uuid: 'org/one', data: '{"roots":{}}' })
        assert.equal(await disk.execute({ ...leaf, operation: 'has' }), true)
        await disk.idle()
        const org = join(directory, 'org%2Fone')
        assert.deepEqual((await readdir(org)).sort(), ['config.json', 'primary'])
        assert.equal(await readFile(join(org, 'primary', 'leaf', '6974656d.json'), 'utf8'), leaf.data)
        assert.equal(await readFile(join(org, 'primary', 'root.json'), 'utf8'), '{"indexes":[]}')
        assert.equal(await readFile(join(org, 'primary', 'branch', 'page.json'), 'utf8'), 'page')
        assert.equal(await readFile(join(org, 'config.json'), 'utf8'), '{"roots":{}}')
        assert.equal(leaf.path, directory, 'Disk does not rewrite the submitted request')
        const reopened = await Disk.init({ directory })
        assert.equal(await reopened.execute({ ...leaf, operation: 'read' }), leaf.data)
        assert.equal(await reopened.execute({ ...leaf, primary: 'other', operation: 'has' }), false)
        assert.throws(() => reopened.execute({ ...leaf, primary: undefined, operation: 'read' }), /require primary/)
        reopened.execute({ ...leaf, operation: 'delete' })
        await reopened.idle()
        assert.equal(await reopened.execute({ ...leaf, operation: 'has' }), false)
    } finally { await rm(directory, { recursive: true, force: true }) }
})

function directory() {
    const files = new Map(), folders = new Map()
    const missing = () => Object.assign(Error('Missing entry'), { name: 'NotFoundError' })
    return {
        async getDirectoryHandle(name, { create } = {}) {
            if (!folders.has(name)) { if (!create) throw missing(); folders.set(name, directory()) }
            return folders.get(name)
        },
        async getFileHandle(name, { create } = {}) {
            if (!files.has(name)) { if (!create) throw missing(); files.set(name, '') }
            return {
                async getFile() { return new Blob([files.get(name)]) },
                async createWritable() {
                    let pending
                    return { async write(data) { pending = data }, async close() { files.set(name, pending) }, async abort() {} }
                }
            }
        },
        async removeEntry(name) { if (!files.delete(name) && !folders.delete(name)) throw missing() },
        async *entries() { yield* files; yield* folders }
    }
}

test('OPFS adapter uses the same execute/queue/cancel contract', async () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { storage: { getDirectory: async () => directory() } } })
    try {
        const disk = await initBrowser({ directory: 'db' })
        const pending = disk.execute(write('cancelled'))
        assert.equal(disk.queue.table.leaves.leaf.data, 'cancelled')
        await disk.execute({ ...write(), operation: 'cancel' })
        assert.equal(await disk.execute({ ...write(), operation: 'has' }), false)
        disk.execute(write('saved'))
        await idle(disk)
        assert.equal(await disk.execute({ ...write(), operation: 'read' }), 'saved')
        assert.deepEqual(Object.keys(disk.queue), [])
    } finally {
        if (previous) Object.defineProperty(globalThis, 'navigator', previous)
        else delete globalThis.navigator
    }
})

test('OPFS resolves configured scopes and organization identities with the same layout', async () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    const root = directory()
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { storage: { getDirectory: async () => root } } })
    try {
        let disk = await initBrowser({ directory: 'default' })
        const request = { operation: 'write', kind: 'leaf', path: 'configured/db', organization_id: 'org', primary: 'primary', uuid: 'item', data: 'saved' }
        assert.equal(await disk.execute({ ...request, operation: 'has' }), false)
        disk.execute(request)
        disk.execute({ ...request, kind: 'config', uuid: 'org', data: '{}' })
        disk.execute({ ...request, kind: 'branch', uuid: 'primary', data: 'catalog' })
        disk.execute({ ...request, kind: 'branch', uuid: 'page', data: 'page' })
        await disk.idle()
        disk = await initBrowser({ directory: 'configured/db' })
        assert.equal(await disk.execute({ ...request, operation: 'read', path: undefined }), 'saved')
        const org = await (await (await root.getDirectoryHandle('configured')).getDirectoryHandle('db')).getDirectoryHandle('org')
        assert.equal(await (await org.getFileHandle('config.json')).getFile().then(file => file.text()), '{}')
        const primary = await org.getDirectoryHandle('primary')
        assert.equal(await (await primary.getFileHandle('root.json')).getFile().then(file => file.text()), 'catalog')
        assert.equal(await (await (await primary.getDirectoryHandle('branch')).getFileHandle('page.json')).getFile().then(file => file.text()), 'page')
        disk.execute({ ...request, uuid: 'logged', data: '😀 logged' })
        await disk.execute({ ...request, operation: 'harvest', kind: 'branch', uuid: 'primary' })
        assert.equal(await disk.execute({ ...request, operation: 'read', uuid: 'logged' }), '😀 logged')
        await disk.idle()
        disk = await initBrowser({ directory: 'configured/db' })
        assert.equal(await disk.execute({ ...request, operation: 'read', uuid: 'logged' }), '😀 logged')
        await disk.idle()
    } finally {
        if (previous) Object.defineProperty(globalThis, 'navigator', previous)
        else delete globalThis.navigator
    }
})

test('queued mutations serve reads immediately, including failed deletes', async () => {
    const hold = gate(), files = new Map([['leaf/6c656166.json', 'stored']]), errors = []
    const disk = createStorage(async (request, path) => {
        if (request.operation === 'write' || request.operation === 'delete') { hold.start(); await hold.wait; throw Error('unavailable') }
        return request.operation === 'has' ? files.has(path) : files.get(path)
    }, { onError: error => errors.push(error) })
    disk.execute(write('queued'))
    await hold.started
    assert.equal(await disk.execute({ ...write(), operation: 'read' }), 'queued')
    disk.execute({ ...write(), operation: 'delete' })
    assert.equal(await disk.execute({ ...write(), operation: 'read' }), undefined)
    assert.equal(await disk.execute({ ...write(), operation: 'has' }), false)
    hold.release()
    await assert.rejects(disk.idle(), /unavailable/)
    assert.equal(disk.queue.table.leaves.leaf.operation, 'delete')
    assert.equal(await disk.execute({ ...write(), operation: 'read' }), undefined)
    assert.equal(errors.length, 2)
})

test('a slow file read cannot resurrect bytes from before an already completed delete', async () => {
    const hold = gate()
    let value = 'stored', reads = 0
    const disk = createStorage(async request => {
        if (request.operation === 'delete') { value = undefined; return true }
        const snapshot = value
        if (!reads++) { hold.start(); await hold.wait }
        return snapshot
    })
    const read = disk.execute({ ...write(), operation: 'read' })
    await hold.started
    disk.execute({ ...write(), operation: 'delete' })
    await disk.idle()
    assert.deepEqual(Object.keys(disk.queue), [])
    hold.release()
    assert.equal(await read, undefined)
    assert.equal(reads, 2)
})

test('UUID reuse under another primary releases both queue groups', async () => {
    const hold = gate()
    const disk = createStorage(async request => { if (request.primary === 'old') { hold.start(); await hold.wait } })
    const original = { ...write('old', 'uuid', 'old'), path: 'shared.json' }
    disk.execute(original)
    await hold.started
    disk.execute({ ...original, primary: 'new', data: 'new' })
    assert.ok(disk.queue.old)
    assert.ok(disk.queue.new)
    hold.release()
    await disk.idle()
    assert.deepEqual(Object.keys(disk.queue), [])
})

test('cancelling the only pending write settles host idle coordination', async () => {
    const disk = createStorage(async () => assert.fail('cancelled request must not execute'))
    disk.execute(write('pending'))
    const idle = disk.idle()
    disk.execute({ ...write(), operation: 'cancel' })
    await idle
    assert.deepEqual(Object.keys(disk.queue), [])
})

test('queued byte writes preserve the text response returned by stored reads', async () => {
    const hold = gate()
    const disk = createStorage(async () => { hold.start(); await hold.wait; return true })
    disk.execute(write(new TextEncoder().encode('hello 😀')))
    await hold.started
    assert.equal(await disk.execute({ ...write(), operation: 'read' }), 'hello 😀')
    hold.release()
    await disk.idle()
})

test('roots and branches take priority over leaves, including arrivals during leaf I/O', async () => {
    const hold = gate(), calls = []
    const disk = createStorage(async request => {
        calls.push(request.uuid)
        if (request.uuid === 'first') { hold.start(); await hold.wait }
    }, { concurrency: 1 })
    disk.execute(write('first', 'first'))
    await hold.started
    disk.execute(write('waiting', 'second'))
    disk.execute({ ...write('branch', 'page'), kind: 'branch' })
    disk.execute({ ...write('config', 'config'), kind: 'config' })
    hold.release()
    await disk.idle()
    assert.deepEqual(calls, ['first', 'page', 'config', 'second'])
})


test('log materialization uses bounded batches and yields to new branch work', async () => {
    const hold = gate(), calls = [], slots = []
    let batches = 0
    const access = async request => { calls.push(request.kind) }
    const disk = createStorage(access, { concurrency: 4, logs: {
        save: async () => {}, write: access,
        async materialize(request, capacity) {
            calls.push('materialize'); slots.push(capacity)
            if (!batches++) { hold.start(); await hold.wait; return false }
            return true
        }
    } })
    disk.execute(write('leaf'))
    await disk.execute({ operation: 'harvest', kind: 'branch', uuid: 'table', primary: 'table' })
    await hold.started
    disk.execute({ ...write('branch', 'page'), kind: 'branch' })
    hold.release()
    await disk.idle()
    assert.deepEqual(calls, ['materialize', 'branch', 'materialize'])
    assert.deepEqual(slots, [4, 4])
})
