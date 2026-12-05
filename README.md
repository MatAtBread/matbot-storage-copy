# @matatbread/matbot-storage-copy

Copy the items a running matbot's storage backend currently shows into another storage backend:
every document namespace (sessions, settings, skills, triggers, whatever plugins keep) and every
file. The copy can be repeated as often as you like. Optionally, the machine can switch onto the new
backend once the copy is complete.

"Currently shows" means what the backend shows whoever runs the move, read through the ordinary
store interfaces. Usually that is everything it holds. A backend that shows different callers
different data copies the caller's view, and the report names the caller.

Of the backend in use it only ever **reads** the data; the one thing it writes there is its own identity
(below). It deletes nothing from the target unless asked to (`deletions`).

## Install

Add it to `plugins:` beside the storage plugin you are moving to. The target plugin only has to be
*installed* where the project resolves packages; it does not need to be loaded, and usually is not,
because a loaded storage plugin is the backend already in use.

```yaml
plugins:
  - '@matatbread/matbot-storage-copy'
```

Node only.

## The `storage_copy` tool

| Action | Purpose |
|---|---|
| `copy` | Copy the current backend into `target` |
| `restore` | Copy a backup held by `from` back into the current backend (below) |
| `status` | Whether a copy or restore is running, and the last one's report, including how a switch went |

`copy` parameters:

| Parameter | Default | Meaning |
|---|---|---|
| `target` | — | The storage plugin, named as `plugins:` would name it: a package name (`@matatbread/matbot-storage-sqlite`) or a path to one |
| `dataDir` | the installation's | Where the target keeps its data |
| `conflicts` | `latest` | How an item that differs on the two sides is resolved (below) |
| `namespaces` | all | Only these namespaces. Required if the current backend cannot list its own |
| `files` | `true` | Copy files too |
| `deletions` | `false` | Also delete from the target what was deleted at the source since the two last agreed (below) |
| `dryRun` | `false` | Decide and report everything; write nothing |
| `switch` | `false` | Put the machine onto the target once the copy is complete (below) |

The target is found by the host's own rules, through `PluginResolver.locate` where the host offers it: in a
matbot source checkout that includes a plugin under `plugins/` named by its package name, exactly as
`plugin add` finds it. A host without `locate` gets this plugin's own lookup (the project's
`node_modules`, or a path). Nothing that would need fetching or installing is found; install it first.

It is opened the same way the host opens a storage plugin at boot: its exported
`plugin.storageBackend.open(dataDir)`. The plugin itself is not loaded, so none of its `setup()`
runs. Opening it runs that package's code with matbot's full access, so every `copy` and `restore` passes through
the permission gate (`storage_copy.copy`; `storage_copy.copy-deleting` with `deletions`; `storage_copy.switch` when switching), keyed by the target.

## Idempotent, and by content

Store versions are random tokens minted at each write, and a file's version is whatever its backend
chose (an mtime on the filesystem, the size on SQLite). So neither says whether two copies are the same.
Every item is compared by a **content hash** instead: a document's JSON, with keys sorted and its
`version` left out, or a file's bytes plus its metadata. An item whose hash already matches is never
written. A second run copies exactly what changed since the first.

Each backend keeps a small **ledger** in a namespace of its own (`matbot-storage-copy`), which is never
copied:

- `self`: the backend's identity, a random id written the first time a copy reads from it or writes into
  it. This is the one write a copy makes to the backend in use.
- One document per namespace and one for files, per backend it has been synced with: the hash each item
  had when the two last agreed, and when.

Each entry records a moment both backends held that content, so the two backends' ledgers are baselines
for each other. A copy from A into B reads B's ledger for A *and* A's ledger for B, and takes the later
entry for each item. So the first copy **back** to where data came from already knows which side
changed, instead of finding a conflict in every item with no `updatedAt`. A ledger kept with some other
backend is never used: it says nothing about this pair.

A ledger written before ledgers named their peer is taken as the target's own, as it was then, and
replaced at the next copy. A backend cloned outside this plugin (a copied directory) carries its
original's identity, and is given one of its own when a copy finds the two the same.

## Conflicts

When the two sides hold different content for one id:

- **`latest`** (default)
  - The side that changed since the two last agreed wins, whichever way that copy went.
  - Where both changed, or the pair was never synced, the newer `updatedAt` wins. That works only when
    both copies carry one, as sessions, triggers and jobs do.
  - Otherwise the item is left alone and reported as a conflict. Settings documents and files carry
    no time, so for them only the ledger can decide.
- **`source`**: the current backend's copy overwrites the target's.
- **`dest`**: the target's copy is kept.

An item the target once had and has since deleted is restored by `source`, stays deleted under
`dest`, and under `latest` stays deleted unless the source has changed since. If the source has
changed, that is a conflict.

An item deleted **at the source** since the two last agreed is counted in the report as `goneFromSource`.
It is deleted from the target only with `deletions: true`, as the policy allows:

- **`latest`**: deleted if the target has not changed it since; otherwise a conflict, and left.
- **`source`**: deleted.
- **`dest`**: kept.

`conflicts: 'source'` with `deletions: true` makes the target an exact mirror of what the source shows,
which is what a backup wants. A namespace the source has emptied is still visited, found through the
ledgers. A document is deleted against the version just read, so an edit landing in between is reported
as a failure rather than deleted. A copy that deletes is asked under its own gate,
`storage_copy.copy-deleting`, so a standing answer for plain copies does not cover it.

The ledger's namespace from before this plugin was renamed (`matbot-data-move`) is bookkeeping too, and is
not copied.

## Files keep their ids

A session refers to an attachment by its file id. A file that arrives under a new id leaves every
message that attached it pointing at nothing, so each file is put with its old id, through
`FileStore.put`'s `id` option, under its own name. Every matbot store honours that option. A store
written before it existed is still handled where it uses the name as the id, as the filesystem and
SQLite stores did, by putting the file with its id as its name.

Which of the two a target does is **tested at run time** by putting probe files and checking their ids,
rather than by a list of packages. A target that fails the probe gets the documents only, and the report says why. A file's
`createdAt` is not carried over, because no `FileStore.put` can set it.

## Switching

With `switch: true`, the copy runs first. Then storage-copy adds the target to the configuration itself,
calling the host's `plugin` tool with `add` and the target spelled as you gave it, in the same turn. The
`plugin.add` permission prompt is the question that decides the switch, asked while you are there to
answer it:

- **Declined** (or the add fails): `switch: { state: 'declined' }`. Nothing is scheduled and the
  machine stays on the storage it was using. The copy stands, and a later move copies only what
  changed.
- **Accepted**: the plugin is added and loaded, and its own setup registers its backend, as every
  storage plugin does. The result says `switch: { state: 'scheduled', by: 'plugin' }`. At the machine's
  next quiescent edge, once every running turn has finished and with entry to the machine barred, a
  final catch-up pass copies whatever was written after the copy read it, including the rest of the
  conversation the move ran in. The host makes the plugin's swap after that pass has settled. `status`
  then reports `switched` with the catch-up's report. The live backend is the plugin's own
  registration, so the switch survives a restart and does not depend on storage-copy staying loaded.

The switch is refused if anything failed, was left in conflict, or was not moved, so that nothing the
machine relies on is left behind. Files must be moved for a switch, otherwise the machine would come
up without its attachments.

On a host with no `plugin` tool (an embedder, which has no configuration to keep a switch in), storage-copy
registers the backend it copied into, **until restart only**. The result says `by: 'storage-copy'` with the
reason under `temporary`. Anything written after that switch is only in the target, and a restart boots
on the host's own backend without it. Do not unload storage-copy after such a switch either: unloading
withdraws its registration and the machine reverts to its boot backend. Where a `plugin` tool exists
there is no way to switch without adding the plugin: a switch nobody was asked about, which only a
restart could undo, is not one a model should be able to make.

Only one storage backend is ever active. If `plugins:` already lists another storage plugin, remove it
after the switch, so that the configuration names only the target.

Do not run `plugin add` for the target yourself, before or after a move. That swap would land at the
next quiescent edge without a catch-up pass. Everything written between the copy and that edge would
then be in the old backend only, including the conversation's own turns, which write their session
back after the copy has read it. `switch: true` is the way to move onto a backend.

A move run from the HTTP tool endpoint (`POST /tools/storage_copy`) has nobody to ask, so the add falls
to the permission policy's standing answers, and is otherwise declined. That endpoint does not hold
the machine, so a turn running elsewhere can reach the edge while the move is still copying.

## Restoring

`restore` is the reverse of `copy`: the storage plugin named by `from` holds a backup, and its items are
written back into the backend in use. It takes `copy`'s parameters, less `target` and `switch`, plus:

| Parameter | Default | Meaning |
|---|---|---|
| `from` | — | The storage plugin holding the backup, named as `target` is |
| `ids` | all | Only these item ids, documents and files alike. Deletions are limited to them too |
| `conflicts` | **`source`** | The backup's copy replaces one that differs. `latest` and `dest` work as for a copy |
| `deletions` | `false` | Also delete what the backup no longer holds, since the two last agreed |

The ledgers are shared with `copy`, so a restore from a backup taken by a copy knows what each side held
when they last agreed: under `latest` it overwrites only what changed in the backup since, and keeps what
changed here.

It is asked under its own gates, `storage_copy.restore` and `storage_copy.restore-deleting`, keyed by the
plugin, so a standing answer for backups does not stand for overwriting the data in use.

What is written, and how:

- **Through the machine's stores, not the backend's.** A write is checked against a swap like any other,
  and a session's write is announced on the bus.
- **Sessions through their runner** (`SessionRunner.write`), between that session's turns. A session with
  a turn in progress is not written and is reported under `busy`, since a turn writes its session back
  whole when it ends: written under the turn, the restore would be undone; queued behind it, it would undo
  the turn. The conversation running the restore is always busy. Restore it from another one.
- **Never `settings`.** Every plugin's settings live there, the permission gate's standing answers among
  them, and the machine refuses that namespace to plugins. A backup's answers restored would be granted
  without anyone being asked. The report lists it under `skipped`.
- **`profile-registry` only when named** in `namespaces`. It says which partitions exist and whose they
  are, and the profiles backend reads it when it opens, so a restored one takes effect at restart.

Plugins that read the storage once, at start (stored functions, skills), are then told to read it again:
storage-copy calls `services.mounted.invalidate('StorageBackend')` (matbot 0.5.4), which reaches them as a
remount at the next quiescent edge, after the restoring turn. `reload` in the result says `reloaded`, or,
on an older host, that they show what they read until a restart. A restore run in a background job is
refused: neither its session writes nor that reload would reach the machine it reports to.

## Limits

- **What is visible, not what is stored.** A move reads through the store interfaces like any other
  caller, so it copies what the backend shows the principal running it, and nothing else. This is a
  boundary, not a gap: whether one principal may read another's data is the deployment's question (an
  auth proxy, a medium with row-level policies), which a plugin cannot answer. Each principal backs up and
  restores their own. A whole-installation backup is a storage-level job (copying `.data`, SQLite's
  `.backup`).
- **A dry run still opens the target.** Opening a backend may create files, for instance SQLite's
  database. A normal run also writes two probes into the target (a document and a file) and deletes
  them again.
- **The switch's catch-up runs behind a bounded barrier.** The machine bars new work for at most 2s
  while a quiescent-edge flusher runs. A catch-up pass longer than that is logged as a warning: work
  admitted after the bound could write to the old backend after the pass has read it. A move copies only
  out of the backend in use, so to pick such a write up, restart on the old backend and move again.
- One copy or restore at a time per process.

## Development

```sh
npm install
npm run typecheck
npm test
```
