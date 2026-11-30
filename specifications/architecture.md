# Architecture

`@cocreate/disk` provides the runtime-specific storage primitive behind one
small interface: `disk.execute({ operation, kind, path, data })`. Shared request validation, path rules and the per-instance queue live in
`src/core.js`; Node uses the local filesystem,
and browser builds use the Origin Private File System. Conditional package
exports select `src/server.js` or `src/client.js` without making callers choose
a second API.

Initialization creates a per-instance object and keeps runtime handles in that
instance's closure. The module does not maintain a global disk registry or
define higher-level database behavior. Callers supply resource identities and a
configured storage scope. Disk constructs physical paths and filenames.

CoCreate DB owns its config, branch, and leaf semantics. It sends logical
`config`, `branch` and `leaf` operations to the attached persistence resource.
Disk maps those identities to organization-scoped files. Generic `file` requests
continue to address an explicit relative filename. Shared path resolution feeds
the queue key as well as actual I/O, so reads, cancellation and writes use the
same address. Platform implementations normalize the configured scope for Node
filesystem paths or browser OPFS paths.

Write/delete acceptance is synchronous and independent of I/O. The adapter owns
its queue, coalescing, execution, failures and retry state. Failed jobs remain
visible, are reported through `onError`, and can be replaced by new submissions.
Read and maintenance operations retain request/response behavior.


Disk owns a public `queue` and the independent writer behind `execute`. Queue
entries group pending, in-flight and failed file requests by primary UUID and resource
UUID, keeping same-path operations serial while allowing different files to run
concurrently. Pending replacement and cancellation do not affect a request that
is already being written. Failed work remains visible until the host handles it.
DB owns indexing and serialized data. Its single attached persistence resource
owns file layout and execution. The engine keeps no provider-specific paths.

## Primary folders

Node and OPFS resolve logical leaf/branch requests into an encoded primary UUID
folder under the organization. The primary branch catalog is `root.json`; index
pages and leaves live in singular `branch/` and `leaf/` directories. Organization
configuration stays at `config.json`. Callers resolve ownership before submitting
requests. The shared queue utility remains independent of filesystem layout.

## Priority writes and harvest logs

The writer has separate priority and leaf queues. Configurations, primary root
catalogs and index pages start before individual leaf files. An in-flight leaf
finishes normally; new priority work prevents additional leaf work from starting.
Strict priority can postpone leaf files under continuous branch traffic.

`execute({ operation: 'harvest', kind: 'branch', primary, uuid: primary, ...scope })`
is asynchronous maintenance, not a CRUD barrier. It waits for that primary's
in-flight leaf writes and relevant configuration/branch writes, then stores the
latest pending leaf writes and deletions together in `<primary>/leaves.log`.
The primary's queue entries remain protected until the log write completes.
Mutations arriving during the snapshot remain queued independently.

The log is one length-indexed snapshot: a JSON header array, newline, then the
concatenated UTF-8 leaf contents. Header entries contain `uuid`, `operation`, and
byte `length`; deletion entries have zero length. Byte positions are derived from
ordered lengths when the header is loaded and are not persisted separately.
Existing logs are merged when another snapshot is stored before materialization.
Node replaces the log using the same temporary-file/rename operation as other
files; OPFS commits through its writable stream. Neither path claims fsync or
power-loss durability.

Reads consult queued state first, the primary log next, and the individual leaf
file last. A log deletion masks an older leaf file. Cold access reconstructs the
log lookup and schedules materialization. A fresh process resumes untouched logs
lazily when their primary is accessed; startup does not scan every primary folder.

Background materialization writes bounded batches within the shared concurrency
limit, rechecks branch priority between batches, and removes
the log only after all its records reach individual files. This already-stored
work does not pin a DB Tree in the public queue. New mutations for that primary
wait behind materialization, preventing an older log from shadowing a newer saved
file after restart. A cold mutation discovers and finishes a leftover log before
writing its new file. Materialization failures leave the log readable; a new
mutation retries the failed work. Failed snapshot writes retain queue protection.

A clear waits for log maintenance as well as regular writes. Cancellation removes
only pending unpersisted requests; it does not erase a committed log record.
Filesystem ownership assumes one active writer per primary, as with ordinary
files; this adds no cross-process locking or election protocol.
