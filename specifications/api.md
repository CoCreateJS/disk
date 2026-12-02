# API

Both package entry points expose the same API:

```js
import Disk from '@cocreate/disk';

const disk = await Disk.init({ directory });
await disk.execute({ operation, kind, path, data });
```

`init(options)` returns an instance with immediate mutation handoff through `execute(request)`, public
`queue` and `errors` maps, and optional host coordination through `idle()`. Each instance owns
its configured directory and runtime handles; there is no shared module-level
storage state.

## Initialization options

| Option | Server default | Browser default | Description |
| --- | --- | --- | --- |
| `onError` | `console.error` | `console.error` | Adapter-owned `(error, request)` reporting for failed writes/deletes. |
| `concurrency` | `16` | `16` | Maximum in-flight writes/deletes per Disk instance. |
| `directory` | `~/.cocreate/db` | `CoCreateDB` | Root directory for this disk instance. Browser paths are relative to OPFS. |
| `bucket` / `buckets` / `bucketTargets` | Disabled | Not supported | Node-only optional Bucket replication config; enables the `createPersistence` wrapper. |

When configured, Disk remains the first stage and completed local logical
`config`, `branch`, and materialized `leaf` writes/deletes enter a separate,
debounced Bucket queue. The wrapper exposes the same `execute`, `queue`, and
`errors` members plus `bucketQueue` and `bucketStatus`. Bucket targets can be
provided as an array or resolved per request/organization. Remote reads are
fallback reads after a local miss and are cached locally. This queue is
instance-local; it does not coordinate cross-process concurrency or cancel an
already in-flight remote request. `clear` affects local Disk only.

## Execute request

| Field | Required | Description |
| --- | --- | --- |
| `operation` | Yes | `read`, `write`, `delete`, `cancel`, `has`, `list`, or `clear`. |
| `kind` | Yes | `leaf`, `branch`, or `config` for logical resources; `file` for an explicit relative filename; `directory` for `list` and `clear`. |
| `path` | Optional for logical resources; required for `file` | Configured storage scope for logical resources. For `file`/`directory`, a relative artifact path under the initialization directory. |
| `data` | For `write` | String or supported file data to write. |
| `primary` | Required for filesystem `leaf`/`branch` | Owning primary branch UUID and queue group. Generic file callers can omit it. |
| `uuid` | Required for `leaf`/`branch` | Logical resource identity and queue key; generic file requests can default to their resolved path. |
| `organization_id` | Optional | Disk encodes this identifier as the organization directory. Omit for standalone unscoped resources. |

Disk constructs logical resource paths below the request's configured `path`,
or below its initialization directory when that field is absent:

```text
<scope>/<encoded organization>/config.json
<scope>/<encoded organization>/<encoded primary>/root.json
<scope>/<encoded organization>/<encoded primary>/branch/<encoded uuid>.json
<scope>/<encoded organization>/<encoded primary>/leaf/<hex-encoded uuid>.json
```

`config` addresses the single organization configuration; keep its UUID stable
(DB uses the organization ID). Primary index catalogs use `branch` with the
primary UUID; Disk stores that catalog as `root.json` inside the primary folder.
Other branch records go in that folder’s `branch/` directory. Every leaf/branch
read, existence check, write, delete and cancellation requires its actual primary.
Disk maintains no secondary UUID ownership locator. Disk never needs a `trees/`
directory or a pluralization map for physical kind directories. Leaf filenames
hex-encode the UUID string bytes. Node scopes can be absolute or relative;
browser scopes are relative to OPFS. Explicit `file` paths retain their generic
relative-path behavior. A provider using `createStorage(access, { resolvePath })`
can supply its own physical addressing while keeping the shared queue lifecycle.

`write` and `delete` synchronously return `{ accepted: true, superseded }` after
queue insertion/replacement. `superseded` describes replacement of an earlier
pending/failed request, not completion of the submitted request. They never
return an I/O completion promise. Invalid requests throw before acceptance.

`read` asynchronously returns contents as text; `has` returns a boolean. Both see
pending/in-flight/failed mutations: writes supply their latest accepted data,
while deletes return `undefined`/`false`. A read overlapping a newer mutation
rechecks that path before returning. This overlay is per path and retains no
permanent deletion tombstones. `list` describes stored directory entries, not
pending changes. Queued byte buffers decode to text; reads of queued streams or
Blobs wait for their writer rather than consuming the source twice. Missing files return `false` from `has`; deletion is idempotent.
Read/list/clear failures reject their response promises.

`idle()` is an optional host/test barrier for adapter execution, never used by DB.
It resolves when queued I/O settles, or rejects if failed work remains. It does
not promise fsync durability. `errors` maps failed paths to errors. After an I/O
failure, `onError(error, request)` reports the error and failed work remains in
`queue`; DB is not notified. Submitting a new mutation to that path replaces the
failed version and retries. Retry timing/policy belongs to the adapter/host.

## Runtime entry points

- Node/default: `@cocreate/disk` or `@cocreate/disk/server`
- Browser: `@cocreate/disk` or `@cocreate/disk/client`

## Queue lifecycle

`queue` is a plain object keyed by `primary`. Each group contains `leaves`,
`branches` and `roots` objects keyed by `uuid`; config/generic file requests
use `roots`. A non-enumerable `size` counts the group's unique resource entries.
Each entry shows the latest request for that resource, covering pending and
in-flight work. Keep kind and resource UUID stable for a given path; primary
ownership may change. Requests and queued data must not be mutated by consumers.

Mutations insert or replace pending work immediately. `cancel` returns
`{ cancelled, inFlight }`, removing pending or failed work without removing a
stored file or aborting an active writer. Pending entries coalesce; in-flight
requests retain their captured data. Failed work stays visible until replaced
or cancelled. Same-path requests serialize; other files can execute concurrently.

`clear` waits for earlier work, clears storage, then executes later accepted
mutations. Later requests are still inserted immediately. Callers must await
`clear` when they need its result. Reads consult their latest accepted version
without waiting for queued writes. Files have no transactional ordering guarantee.

### Harvest maintenance

`operation: 'harvest'`, with `kind: 'branch'`, `uuid: primary`, and the normal
organization/scope/primary fields, returns a promise. The filesystem adapters
prioritize the primary's storage and snapshot pending leaves into `leaves.log`.
The public queue clears those versions only after log storage completes; newer
versions remain queued. It does not wait for later individual-file materialization.
`idle()` also waits for that background materialization and reports its errors.
Generic `createStorage` providers without leaf-log support leave harvest requests
as no-ops; their queue continues to protect unfinished storage normally.
