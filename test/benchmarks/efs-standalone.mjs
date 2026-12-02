import assert from 'node:assert/strict'
import { access, mkdir, readdir, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import Disk from '../../src/server.js'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const resultRoot = join(repo, 'test/benchmarks/results')
const arguments_ = process.argv.slice(2)
const recordArgument = arguments_.find(value => value.startsWith('--records='))
const recordsPerMount = Number(recordArgument?.slice('--records='.length) ?? 2_000)
const mounts = arguments_.filter(value => !value.startsWith('--records='))
const concurrency = 16
const primaryCount = 3
const updateCount = Math.floor(recordsPerMount / 10)
const deleteCount = updateCount
const stamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-')

if (!Number.isInteger(recordsPerMount) || recordsPerMount < primaryCount * 3)
    throw new Error('--records must be an integer of at least nine')
if (!mounts.length) throw new Error('Usage: node test/benchmarks/efs-standalone.mjs [--records=2000] <efs-mount> [<efs-mount> ...]')

const isFile = async path => {
    try { await access(path); return true }
    catch (error) { if (error.code === 'ENOENT') return false; throw error }
}

function payloadFor(uuid, sequence, revision = 0) {
    const payload = `efs-range-${sequence}-😀-λ-漢字-`.repeat(48)
    return JSON.stringify({ uuid, sequence, revision, payload })
}

function leafRequest(scope, primary, operation, uuid, data) {
    return { ...scope, primary, operation, kind: 'leaf', uuid, ...(data === undefined ? {} : { data }) }
}

function primaryRequest(scope, operation, primary, data) {
    return { ...scope, operation, kind: 'branch', uuid: primary, primary, data }
}

function leafPath(root, organizationId, primary, uuid) {
    return join(root, organizationId, primary, 'leaf', `${Buffer.from(uuid).toString('hex')}.json`)
}

async function forEachLimit(values, limit, callback) {
    let next = 0
    await Promise.all(Array.from({ length: Math.min(limit, values.length) }, async () => {
        for (;;) {
            const index = next++
            if (index >= values.length) return
            await callback(values[index], index)
        }
    }))
}

async function settle(disk) {
    await disk.idle()
    assert.equal(Object.keys(disk.queue).length, 0, 'Disk queue should be empty after idle()')
    assert.equal(disk.errors.size, 0, 'Disk adapter should have no background I/O errors')
}

async function runMount(mount, mountIndex) {
    const mountRoot = resolve(mount)
    const runRoot = join(mountRoot, 'CoCreateDB', 'benchmarks', `efs-direct-disk-${stamp}`, `mount-${mountIndex + 1}`)
    const organizationId = `efs-direct-${stamp}-org-${mountIndex + 1}`
    const scope = { organization_id: organizationId }
    const primaryIds = Array.from({ length: primaryCount }, (_, index) => `primary-${index + 1}`)
    const records = []
    const byPrimary = new Map(primaryIds.map(primary => [primary, []]))
    const disk = await Disk.init({ directory: runRoot, concurrency })

    const started = performance.now()
    try {
        for (const primary of primaryIds) {
            const rootWrite = disk.execute(primaryRequest(scope, 'write', primary, JSON.stringify({ uuid: primary, indexes: [] })))
            assert.equal(rootWrite?.accepted, true)
        }

        const writesStarted = performance.now()
        for (let sequence = 0; sequence < recordsPerMount; sequence++) {
            const primary = primaryIds[sequence % primaryCount]
            const uuid = `record-${String(sequence).padStart(8, '0')}`
            const record = { primary, uuid, sequence }
            records.push(record)
            byPrimary.get(primary).push(record)
            const accepted = disk.execute(leafRequest(scope, primary, 'write', uuid, payloadFor(uuid, sequence)))
            assert.equal(accepted?.accepted, true)
        }
        const enqueueMs = performance.now() - writesStarted

        const harvestStarted = performance.now()
        await Promise.all(primaryIds.map(primary => disk.execute(primaryRequest(scope, 'harvest', primary))))
        const harvestMs = performance.now() - harvestStarted

        const rangeReads = []
        for (let index = 0; index < primaryIds.length; index++) {
            const primary = primaryIds[index]
            const group = byPrimary.get(primary)
            const logPath = join(runRoot, organizationId, primary, 'leaves.log')
            const logBytes = (await stat(logPath)).size
            assert.ok(logBytes > 0, `harvest log missing or empty for ${primary}`)

            // Select a leaf absent from its individual file. A successful read
            // must therefore retrieve its byte range from leaves.log on EFS.
            const preferred = [0, Math.floor(group.length / 2), group.length - 1]
            const candidates = [...new Set([...preferred, ...group.map((_, n) => n)])]
            let record
            for (const candidate of candidates) {
                const possible = group[candidate]
                if (!await isFile(leafPath(runRoot, organizationId, primary, possible.uuid))) {
                    record = possible
                    break
                }
            }
            assert.ok(record, `no range-backed leaf remained for ${primary}`)

            const before = performance.now()
            const value = await disk.execute(leafRequest(scope, record.primary, 'read', record.uuid))
            const readMs = performance.now() - before
            assert.deepEqual(JSON.parse(value), JSON.parse(payloadFor(record.uuid, record.sequence)))
            rangeReads.push({ primary, uuid: record.uuid, sequence: record.sequence, logBytes, readMs,
                resultBytes: Buffer.byteLength(value) })
        }

        const materializeStarted = performance.now()
        await settle(disk)
        const materializeMs = performance.now() - materializeStarted
        let materializedLeafFiles = 0
        for (const primary of primaryIds) {
            const files = await readdir(join(runRoot, organizationId, primary, 'leaf'))
            materializedLeafFiles += files.length
            assert.equal(files.length, byPrimary.get(primary).length, `materialized leaf count mismatch for ${primary}`)
            assert.equal(await isFile(join(runRoot, organizationId, primary, 'leaves.log')), false, `temporary log remains for ${primary}`)
        }
        assert.equal(materializedLeafFiles, recordsPerMount)

        const readStarted = performance.now()
        await forEachLimit(records, concurrency, async record => {
            const value = await disk.execute(leafRequest(scope, record.primary, 'read', record.uuid))
            assert.deepEqual(JSON.parse(value), JSON.parse(payloadFor(record.uuid, record.sequence)))
        })
        const readAllMs = performance.now() - readStarted

        const updated = records.slice(0, updateCount)
        const updateStarted = performance.now()
        for (const record of updated) {
            const accepted = disk.execute(leafRequest(scope, record.primary, 'write', record.uuid, payloadFor(record.uuid, record.sequence, 1)))
            assert.equal(accepted?.accepted, true)
        }
        await settle(disk)
        const updateMs = performance.now() - updateStarted
        for (const record of updated.slice(0, Math.min(25, updated.length))) {
            const value = JSON.parse(await disk.execute(leafRequest(scope, record.primary, 'read', record.uuid)))
            assert.equal(value.revision, 1)
        }

        const deleted = records.slice(updateCount, updateCount + deleteCount)
        const deleteStarted = performance.now()
        for (const record of deleted) {
            const accepted = disk.execute(leafRequest(scope, record.primary, 'delete', record.uuid))
            assert.equal(accepted?.accepted, true)
        }
        await settle(disk)
        const deleteMs = performance.now() - deleteStarted
        for (const record of deleted) assert.equal(await disk.execute(leafRequest(scope, record.primary, 'has', record.uuid)), false)
        for (const record of records.slice(updateCount + deleteCount, updateCount + deleteCount + Math.min(25, records.length)))
            assert.equal(await disk.execute(leafRequest(scope, record.primary, 'has', record.uuid)), true)

        let finalLeafFiles = 0
        for (const primary of primaryIds)
            finalLeafFiles += (await readdir(join(runRoot, organizationId, primary, 'leaf'))).length
        assert.equal(finalLeafFiles, recordsPerMount - deleteCount)
        await settle(disk)

        return {
            mountRoot,
            fileSystemRoot: runRoot,
            organizationId,
            recordsSubmitted: recordsPerMount,
            primaryTrees: primaryCount,
            writeEnqueueMs: enqueueMs,
            harvestToLogMs: harvestMs,
            rangeReads,
            materializeToLeafFilesMs: materializeMs,
            materializedLeafFiles,
            readAllFilesMs: readAllMs,
            updatedRecords: updated.length,
            updateAndIdleMs: updateMs,
            deletedRecords: deleted.length,
            deleteAndIdleMs: deleteMs,
            finalLeafFiles,
            finalDiskQueueGroups: Object.keys(disk.queue).length,
            finalDiskErrors: disk.errors.size,
            elapsedMs: performance.now() - started
        }
    } finally {
        await disk.idle().catch(() => {})
    }
}

const results = []
for (let index = 0; index < mounts.length; index++) results.push(await runMount(mounts[index], index))

const result = { status: 'passed', benchmark: 'standalone-disk-efs-range-lifecycle', recordsPerMount, concurrency,
    mountsTested: results.length, notes: 'Direct @cocreate/disk calls; no CoCreateDB. Range reads are verified before individual leaf files exist; all writes, updates, and deletes are awaited with Disk.idle().', results }
const resultDirectory = join(resultRoot, `efs-standalone-${stamp}`)
await mkdir(resultDirectory, { recursive: true })
await writeFile(join(resultDirectory, 'result.json'), JSON.stringify(result, null, 2) + '\n')
console.log(JSON.stringify({ ...result, resultDirectory }, null, 2))
