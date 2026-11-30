import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Disk from '../src/server.js'
import { createStorage, artifactPath } from '../src/core.js'
import { createLeafLogs } from '../src/log.js'

const scope = { primary: 'table', organization_id: 'org' }
const write = (uuid, data) => ({ ...scope, operation: 'write', kind: 'leaf', uuid, data })
const harvest = { ...scope, operation: 'harvest', kind: 'branch', uuid: scope.primary }
const missing = () => Object.assign(Error('Missing'), { code: 'ENOENT' })

function fixture() {
    const files = new Map()
    let failLog = false, failMaterialize = false
    const raw = async (request, path) => {
        if (request.operation === 'write') {
            if (failLog && path.endsWith('leaves.log')) throw Error('log failed')
            if (failMaterialize && request.kind === 'leaf') throw Error('materialize failed')
            files.set(path, request.data); return true
        }
        if (request.operation === 'delete') { files.delete(path); return true }
        if (request.operation === 'has') return files.has(path)
        if (!files.has(path)) throw missing()
        return files.get(path)
    }
    const open = ({ stopped = false, saving } = {}) => {
        const logs = createLeafLogs(raw, artifactPath, async (path, position, length) => {
            if (!files.has(path)) throw missing()
            return Buffer.from(files.get(path)).subarray(position, position + length).toString('utf8')
        })
        if (saving) { const save = logs.save; logs.save = async (...args) => { await saving(); return await save(...args) } }
        if (stopped) logs.materialize = () => new Promise(() => {}) // Simulate process loss after log storage.
        return createStorage(raw, { resolvePath: artifactPath, logs, onError() {} })
    }
    return { files, open, failLog: value => { failLog = value }, failMaterialize: value => { failMaterialize = value } }
}

test('harvest logs preserve Unicode lengths, latest versions and deletions across restart', async () => {
    const f = fixture(), disk = f.open({ stopped: true })
    f.files.set(artifactPath(write('deleted')), 'old file')
    disk.execute(write('a', 'old'))
    disk.execute(write('a', '😀 newer\nvalue'))
    disk.execute({ ...write('deleted'), operation: 'delete' })
    await disk.execute(harvest)
    assert.equal(disk.queue.table, undefined, 'durable log no longer pins Tree memory')
    const text = f.files.get('org/table/leaves.log')
    const entries = JSON.parse(text.slice(0, text.indexOf('\n')))
    assert.equal(entries[0].length, Buffer.byteLength('😀 newer\nvalue'))
    assert.equal(entries[1].length, 0)
    const reopened = f.open()
    assert.equal(await reopened.execute({ ...write('a'), operation: 'read' }), '😀 newer\nvalue')
    assert.equal(await reopened.execute({ ...write('deleted'), operation: 'has' }), false)
    await reopened.idle()
    assert.equal(f.files.has('org/table/leaves.log'), false)
    assert.equal(f.files.get(artifactPath(write('a'))), '😀 newer\nvalue')
    assert.equal(f.files.has(artifactPath(write('deleted'))), false)
})

test('cold writes and a second harvest cannot be shadowed by an older log', async () => {
    const f = fixture(), first = f.open({ stopped: true })
    first.execute(write('a', 'old'))
    first.execute(write('b', 'keep'))
    await first.execute(harvest)
    const second = f.open({ stopped: true })
    second.execute(write('a', 'new'))
    await second.execute(harvest)
    const third = f.open()
    third.execute(write('a', 'newest'))
    await third.idle()
    assert.equal(await third.execute({ ...write('a'), operation: 'read' }), 'newest')
    assert.equal(await third.execute({ ...write('b'), operation: 'read' }), 'keep')
    await third.idle()
})

test('failed log writes keep queue protection and can be retried', async () => {
    const f = fixture(), disk = f.open()
    f.failLog(true)
    disk.execute(write('a', 'value'))
    await assert.rejects(disk.execute(harvest), /log failed/)
    assert.ok(disk.queue.table.leaves.a)
    assert.equal(await disk.execute({ ...write('a'), operation: 'read' }), 'value')
    f.failLog(false)
    await disk.execute(harvest)
    await disk.idle()
    assert.equal(disk.queue.table, undefined)
})

test('failed materialization keeps the log readable and a new mutation retries it', async () => {
    const f = fixture(), disk = f.open()
    f.failMaterialize(true)
    disk.execute(write('a', 'saved'))
    await disk.execute(harvest)
    await assert.rejects(disk.idle(), /materialize failed/)
    assert.equal(await disk.execute({ ...write('a'), operation: 'read' }), 'saved')
    f.failMaterialize(false)
    disk.execute(write('a', 'new'))
    await disk.idle()
    assert.equal(await disk.execute({ ...write('a'), operation: 'read' }), 'new')
    await disk.idle()
})

test('filesystem harvest stores one primary log before background materialization', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'disk-log-'))
    try {
        const disk = await Disk.init({ directory })
        disk.execute(write('a', 'one'))
        disk.execute(write('b', 'two'))
        disk.execute({ ...harvest, operation: 'write', data: '{}' })
        await disk.execute(harvest)
        const path = join(directory, 'org', 'table', 'leaves.log')
        assert.equal(JSON.parse(readFileSync(path, 'utf8').split('\n')[0]).length, 2)
        assert.ok(existsSync(join(directory, 'org', 'table', 'root.json')))
        await disk.idle()
        assert.equal(existsSync(path), false)
        const reopened = await Disk.init({ directory })
        assert.equal(await reopened.execute({ ...write('a'), operation: 'read' }), 'one')
        await reopened.idle()
    } finally { await rm(directory, { recursive: true, force: true }) }
})


test('updates arriving during log storage remain queued and override the snapshot', async () => {
    let started, release
    const entered = new Promise(resolve => { started = resolve })
    const gate = new Promise(resolve => { release = resolve })
    const f = fixture(), disk = f.open({ stopped: true, saving: async () => { started(); await gate } })
    disk.execute(write('a', 'old'))
    const storing = disk.execute(harvest)
    await entered
    disk.execute(write('a', 'new'))
    assert.equal(await disk.execute({ ...write('a'), operation: 'read' }), 'new')
    release()
    await storing
    assert.equal(disk.queue.table.leaves.a.data, 'new')
    assert.equal(await disk.execute({ ...write('a'), operation: 'read' }), 'new')
})


test('materialization failure retains a concurrently queued update without hanging idle', async () => {
    const f = fixture(), disk = f.open()
    disk.execute(write('a', 'saved'))
    await disk.execute(harvest)
    f.failMaterialize(true)
    disk.execute(write('a', 'pending'))
    await assert.rejects(disk.idle(), /materialize failed/)
    assert.equal(await disk.execute({ ...write('a'), operation: 'read' }), 'pending')
    assert.equal(disk.queue.table.leaves.a.data, 'pending')
    f.failMaterialize(false)
    disk.execute(write('a', 'retry'))
    await disk.idle()
    assert.equal(await disk.execute({ ...write('a'), operation: 'read' }), 'retry')
    await disk.idle()
})
