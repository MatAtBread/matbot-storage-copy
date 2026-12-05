# @matatbread/matbot-data-move

Copy the items a running matbot's storage backend currently shows into another storage backend:
every document namespace (sessions, settings, skills, triggers, whatever plugins keep) and every
file. The copy can be repeated as often as you like. Optionally, the machine can switch onto the new
backend once the copy is complete.

"Currently shows" means what the backend shows whoever runs the move, read through the ordinary
store interfaces. Usually that is everything it holds. A backend that shows different callers
different data copies the caller's view, and the report names the caller.

It only ever **reads** the backend in use, and it never deletes anything from the target.

## Install

Add it to `plugins:` beside the storage plugin you are moving to. The target plugin only has to be
*installed* where the project resolves packages; it does not need to be loaded, and usually is not,
because a loaded storage plugin is the backend already in use.

```yaml
plugins:
  - '@matatbread/matbot-data-move'
```

Node only.

## The `data_move` tool

| Action | Purpose |
|---|---|
| `move` | Copy the current backend into `target` |
| `status` | Whether a move is running, and the last move's report, including how a switch went |

`move` parameters:

| Parameter | Default | Meaning |
|---|---|---|
| `target` | — | The storage plugin, named as `plugins:` would name it: a package name (`@matatbread/matbot-storage-sqlite`) or a path to one |
| `dataDir` | the installation's | Where the target keeps its data |
| `conflicts` | `latest` | How an item that differs on the two sides is resolved (below) |
| `namespaces` | all | Only these namespaces. Required if the current backend cannot list its own |
| `files` | `true` | Copy files too |
| `dryRun` | `false` | Decide and report everything; write nothing |
| `switch` | `false` | Put the machine onto the target once the copy is complete (below) |
| `persist` | `true` | With `switch`: once switched, ask the conversation to add the target to the configuration |

The target is found by the host's own rules, through `PluginResolver.locate` where the host offers it: in a
matbot source checkout that includes a plugin under `plugins/` named by its package name, exactly as
`plugin add` finds it. A host without `locate` gets this plugin's own lookup (the project's
`node_modules`, or a path). Nothing that would need fetching or installing is found; install it first.

It is opened the same way the host opens a storage plugin at boot: its exported
`plugin.storageBackend.open(dataDir)`. The plugin itself is not loaded, so none of its `setup()`
runs. Opening it runs that package's code with matbot's full access, so every `move` passes through
the permission gate (`data_move.move`, or `data_move.switch` when switching), keyed by the target.

## Idempotent, and by content

Store versions are random tokens minted at each write, and a file's version is whatever its backend
chose (an mtime on the filesystem, the size on SQLite). So neither says whether two copies are the same.
Every item is compared by a **content hash** instead: a document's JSON, with keys sorted and its
`version` left out, or a file's bytes plus its metadata. An item whose hash already matches is never
written. A second run copies exactly what changed since the first.

The target keeps a small **ledger** in a namespace of its own (`matbot-data-move`). It records the
hash each item was last synced at, so the next run can tell *which side* changed since then. The
ledger is never copied on when that backend is later the source.

## Conflicts

When the two sides hold different content for one id:

- **`latest`** (default)
  - The side that changed since the last move wins.
  - Where both changed, or the pair was never synced, the newer `updatedAt` wins. That works only when
    both copies carry one, as sessions, triggers and jobs do.
  - Otherwise the item is left alone and reported as a conflict. Settings documents and files carry
    no time, so for them only the ledger can decide.
- **`source`**: the current backend's copy overwrites the target's.
- **`dest`**: the target's copy is kept.

An item the target once had and has since deleted is restored by `source`, stays deleted under
`dest`, and under `latest` stays deleted unless the source has changed since. If the source has
changed, that is a conflict.

An item deleted **at the source** is not deleted from the target. It is counted in the report as
`goneFromSource`.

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

With `switch: true`, the copy runs first and the result is returned with `switch: { state: 'scheduled' }`.
The swap itself happens at the machine's next quiescent edge: once the turn that asked for it, and
every other running turn, has finished. At that edge, with entry to the machine barred, a final
catch-up pass copies whatever was written after the copy read it. The target is then registered as
the `StorageBackend`, and `status` reports `switched` with the catch-up's report.

The switch is refused if anything failed, was left in conflict, or was not moved, so that nothing the
machine relies on is left behind. Files must be moved for a switch, otherwise the machine would come
up without its attachments.

**A switch lasts until restart**, so once it has happened the conversation that asked for the move is
asked to keep it. data-move submits a message to that conversation, which runs as a turn on the new
backend and calls the host's `plugin` tool to add the target, spelled as you gave it. The `plugin.add`
permission prompt appears in that conversation as usual. `persist: false` leaves this out, and
`status` reports what happened under `switch.persist`. A turn is used because the switch happens at the
quiescent edge, where nobody can be asked, and adding a plugin to the configuration is the host's
business, behind its own gate. The boot opens the *first* storage plugin listed in `plugins:`, so
remove any other storage plugin listed ahead of it.

Copying without `switch` and then running `plugin add` is **not** an exact copy. The added plugin
registers its backend at once, and that swap lands at the quiescent edge after the `plugin add` turn.
Everything written between the copy and that edge is in the old backend only. That includes the
conversation the move ran in, whose turns write their session back after the copy has read it, so
those turns disappear once the machine reads the copy. Switch first; the add that follows the switch is what keeps it. Without the add, the machine boots on
the old backend, and anything written since the switch is only in the new one. For the same reason, do not unload this
plugin after a switch: unloading withdraws its registration and the machine reverts to its boot
backend.

## Limits

- **One direction.** It copies from the backend in use to another. To go back, switch and move the
  other way.
- **What is visible, not what is stored.** A move reads through the store interfaces like any other
  caller, so it copies what the backend shows the principal running it, and nothing else.
- **A dry run still opens the target.** Opening a backend may create files, for instance SQLite's
  database. A normal run also writes two probes into the target (a document and a file) and deletes
  them again.
- **The switch's catch-up runs behind a bounded barrier.** The machine bars new work for at most 2s
  while a quiescent-edge flusher runs. A catch-up pass longer than that is logged as a warning: work
  admitted after the bound could write to the old backend after the pass has read it. A move copies only
  out of the backend in use, so to pick such a write up, restart on the old backend and move again.
- One move at a time per process.

## Development

```sh
npm install
npm run typecheck
npm test
```
