# CoCreate Disk

`@cocreate/disk` provides one composable `execute` interface backed by the
local filesystem in Node.js and the Origin Private File System in browsers.
The package owns disk I/O and physical addressing. Callers supply logical
identities and a configured storage scope, or explicit relative paths for
generic file operations.

See the [architecture](specifications/architecture.md) and [API contract](specifications/api.md).

## Initialize

```js
import Disk from '@cocreate/disk';

const disk = await Disk.init({ directory: '/var/lib/cocreate/db' });
server.disk = disk;
```

In a browser, omit `directory` or provide a relative path within OPFS:

```js
const disk = await Disk.init({ directory: 'CoCreateDB' });
```

The package's conditional exports select the server or browser implementation.
Explicit `@cocreate/disk/server` and `@cocreate/disk/client` imports are also
available.

## CoCreate Persistence with Bucket replication

The Node adapter can optionally mirror completed local writes and deletes to
one or more S3-compatible bucket targets. Disk remains the first persistence
stage: its existing queue, priority handling, and leaf-log materialization run
first. Each logical file is offered to the Bucket queue after its local file
write completes. Bucket writes are debounced and bounded per process; targets
for one organization are written in parallel.

```js
const persistence = await Disk.init({
    directory: '/var/lib/cocreate/db',
    bucket: {
        debounceMs: 2000,
        retryMs: 3000,
        concurrency: 4,
        targets: request => bucketTargetsFor(request.organization_id)
    }
});

persistence.execute(request); // local Disk acceptance stays asynchronous
console.log(persistence.bucketStatus); // separate remote backlog
```

`bucket` (or `buckets` / `bucketTargets`) may be a target, an array of targets,
or a configuration with `targets` / `targetsByOrganization`. A target accepts
`url` or `endpoint` plus `bucket`, `region`, `prefix`, and `credentials` (an
object or async provider); AWS credential environment variables are used when
credentials are omitted. Node's native `fetch` performs requests. Do not put
long-lived credentials in source files.

Reads check local Disk first and fetch from configured Bucket targets on a
local miss, then cache the fetched value locally. Local `clear` only clears the
local Disk cache. `cancel` removes matching work that has not started in the
local Bucket queue; it cannot recall an in-flight HTTP request or coordinate
cancellation across processes. The Bucket concurrency and debounce settings are
per persistence instance, not a global rate limit. `idle()` includes both Disk
and Bucket work and can remain pending while Bucket retries continue.

The package remains published/imported as `@cocreate/disk` for compatibility;
the Node server entry also exports `createPersistence` and `createBucketTarget`
for explicit composition.

## Execute operations

```js
disk.execute({
    operation: 'write',
    kind: 'file',
    path: 'branches/root.json',
    data: JSON.stringify({ uuid: 'root' })
});

const contents = await disk.execute({
    operation: 'read',
    kind: 'file',
    path: 'branches/root.json'
});
```

Supported file operations are `read`, `write`, `delete`, `cancel`, and `has`;
`list` and `clear` use `kind: 'directory'`. Paths are relative to the configured
disk directory. The server implementation rejects paths that escape that
directory. Mutations return immediately after queue insertion. The adapter reports write
errors through `onError(error, request)` and retains failed work in its queue;
read and maintenance failures reject their response promises.

Database-specific concepts such as branches, leaves, and configuration remain
in CoCreate DB. DB supplies logical identities and calls `disk.execute`.

## Queue ownership

Each initialized Disk exposes `execute(request)` and an adapter-owned `queue`.
Writes and deletes enter this queue automatically and run with at most 16
concurrent file operations by default (`init({ concurrency })` can override it).
Pending versions for the same path coalesce, and writes to that path serialize.
Reads see the latest accepted queued version without draining pending writes.

DB requests use `kind: 'leaf' | 'branch' | 'config'`, a `primary` group UUID,
resource `uuid`, and `organization_id`. Optional `path` selects only the configured
storage scope; it contains no generated directories or artifact filename. Disk
stores one organization `config.json` and a folder per primary UUID containing
`root.json`, `branch/`, and `leaf/`. Primary index catalogs arrive as branch
records whose UUID equals the primary UUID. Leaf and branch requests require
the owning primary; Disk does not discover ownership or scan folders. Generic callers can use `kind: 'file'`
with an explicit relative filename.

```js
const request = {
    operation: 'write', kind: 'leaf', primary: primaryUuid, uuid,
    organization_id: organizationId, data: serializedFile
};
const accepted = disk.execute(request); // Immediate handoff, not durability.
console.log(disk.queue[primaryUuid]?.leaves[uuid]);
disk.execute({ ...request, operation: 'cancel' });
```

`cancel` removes pending work; `delete` removes a stored file. A writer that has
already taken a request finishes normally. Queue entries cover both pending and
in-flight work and disappear only after completion. They are for inspection;
use `execute` to change queued work. Disk does not call Persistence or know about
servers/workers. DB supplies the same serialized changes to its independent
Persistence adapter.

The Node and browser entry points also export `createStorage(access, options)`.
Provider adapters can reuse Disk's path validation, write coalescing, per-path
ordering, bounded concurrency and queue tracking while implementing their own
storage operations in `access(request, path)`.

For host shutdown or tests, `await disk.idle()` waits for adapter execution and
rejects if failed work remains. DB never calls this barrier. `disk.errors` maps
failed paths to their errors; a new write/delete to the path replaces that failed
version and retries. Application retry timing and replication remain external.

Configurations and branches have priority over individual leaf files. When DB
selects a primary for harvesting, Disk can preserve its pending leaves together
in `leaves.log`, then materialize their individual files in the background.
Reads resolve queued changes, logged changes, then leaf files. Logs contain an
ordered UUID/operation/byte-length header and the serialized leaf contents;
positions are derived on loading. See [architecture](specifications/architecture.md)
for restart, deletion, failure, and scheduling behavior.

A bounded harvest-log diagnostic is available with
`node test/benchmarks/harvest.mjs`. It submits 10,000 leaves to one primary,
measures queue acceptance, log readiness and individual-file materialization
separately, verifies logged reads and records sampled process memory. It uses a
temporary directory and removes its fixtures after completion.
