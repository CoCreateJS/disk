import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import Disk from '../../src/server.js'

const records = 10_000
const output = resolve(process.argv[2] ?? 'test/benchmarks/results/harvest-10k')
const directory = await mkdtemp(join(tmpdir(), 'disk-harvest-bench-'))
const scope = { primary: 'table', organization_id: 'organization' }
const request = (operation, kind, uuid, data) => ({ ...scope, operation, kind, uuid, data })
const memory = () => ({ ...process.memoryUsage() })
let disk
try {
    disk = await Disk.init({ directory })
    const initialMemory = memory(), start = performance.now()
    disk.execute(request('write', 'config', scope.organization_id, '{}'))
    disk.execute(request('write', 'branch', scope.primary, '{"indexes":[]}'))
    for (let i = 0; i < records; i++) disk.execute(request('write', 'leaf', `item-${i}`, JSON.stringify({ uuid: `item-${i}`, score: i, text: 'Unicode 😀' })))
    const accepted = performance.now()
    await disk.execute(request('harvest', 'branch', scope.primary))
    const logged = performance.now(), memoryAtLog = memory()
    // Synchronous inspection captures the log before the background worker gets its next turn.
    const log = readFileSync(join(directory, scope.organization_id, scope.primary, 'leaves.log'), 'utf8')
    const logRecords = JSON.parse(log.slice(0, log.indexOf('\n'))).length
    const protectedQueueAfterLog = Object.keys(disk.queue).length
    for (const i of [0, records / 2, records - 1]) {
        const value = JSON.parse(await disk.execute(request('read', 'leaf', `item-${i}`)))
        if (value.score !== i) throw Error('Log lookup mismatch')
    }
    await disk.idle()
    const complete = performance.now()
    const files = await readdir(join(directory, scope.organization_id, scope.primary, 'leaf'))
    if (logRecords !== records || files.length !== records || protectedQueueAfterLog !== 0) throw Error('Incomplete harvest lifecycle')
    const result = { status: 'passed', records, queueAcceptanceMs: accepted - start,
        logReadyMs: logged - start, individualFileMaterializationMs: complete - logged,
        totalMs: complete - start, logBytes: Buffer.byteLength(log), logRecords,
        protectedQueueAfterLog, completedLeafFiles: files.length,
        memory: { initial: initialMemory, logReady: memoryAtLog, completed: memory() },
        notes: 'Synthetic single-primary Disk workload. Log-ready is not fsync durability. Memory samples are not peaks; no GC was forced.' }
    await mkdir(output, { recursive: true })
    await writeFile(join(output, 'result.json'), JSON.stringify(result, null, 2) + '\n')
    console.log(JSON.stringify(result, null, 2))
} finally {
    if (disk) await disk.idle()
    await rm(directory, { recursive: true, force: true })
}
