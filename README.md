# @matatbread/matbot-storage-copy

Copy stored data between a running matbot's storage backend and another storage plugin's backend, in
either direction: every document namespace (sessions, settings, skills, triggers, whatever plugins keep)
and every file. A copy can be repeated as often as you like, and moves only what changed. It backs up,
moves a machine onto a new backend, and restores from a backup.

"Currently shows" means what the backend shows whoever runs the move, read through the ordinary
store interfaces. Usually that is everything it holds. A backend that shows different callers
different data copies the caller's view, and the report names the caller.

A `copy` only ever **reads** the backend in use; the one thing it writes there is its own identity
(below). A `restore` writes into it, under its own gate. Neither deletes anything unless asked to
(`deletions`). A `reconcile` compares the two both ways and writes nothing to either.

## Use cases

| To | Call | Notes |
|---|---|---|
| Back up, and keep running where you are | `copy` with `target` | Repeat to bring the backup up to date. Items deleted here since stay in the backup, counted as `goneFromSource` |
| Keep an exact mirror | `copy`, `conflicts: 'source'`, `deletions: true` | The backup ends up holding exactly what this backend shows |
| Move onto a new backend | `copy` with `target` and `switch: true` | Asks to add the plugin; switches once the turn ends, after a catch-up pass ([Switching](#switching)) |
| Restore everything from a backup | `restore` with `from` | Backup's copy wins where they differ; nothing is deleted ([Restoring](#restoring)) |
| Return to the backup's exact state | `restore`, `deletions: true` | Also deletes what the backup does not hold. `settings` and sessions with a turn running are left as they are |
| Bring back one deleted session or file | `restore`, `ids: [...]` | `source` (the default) is what brings back an item deleted here: `latest` and `dest` both treat that deletion as this side's choice |
| Merge two backends | `copy` then `restore`, both `conflicts: 'latest'` | Each side gets what changed on the other since they last agreed; changed on both is reported as a conflict. Add `deletions: true` to carry deletions both ways |
| Fill in what is missing, overwriting nothing | either, `conflicts: 'dest'` | Adds items the receiving side never had; keeps everything it has, and everything it deleted |
| See how the two differ, both ways | `reconcile` with `with` | Which side changed what since they last agreed, with each side's `updatedAt`, and what `copy` and `restore` under `latest` would each do ([Reconciling](#reconciling)) |
| Look at both copies of a few items | `reconcile`, `ids: [...]` | Each side's document and the top-level fields that differ |
| Settle items the two never agreed on | `copy` or `restore`, `ids: [...]`, `conflicts: 'source'` | `copy` keeps this side's, `restore` the backup's. Either records that the two agreed, so the item leaves `unsynced` for good ([Never agreed](#never-agreed)) |
| See what one of these would do | add `dryRun: true` | Writes nothing (but opens the other backend) |
| Find out which storage is in use | `status` | `current` names the plugin, or `'host'` for the machine's own. Every result carries it too |

## Install

Add it to `plugins:` beside the storage plugin you are moving to. The target plugin only has to be
*installed* where the project resolves packages; it does not need to be loaded, and usually is not,
because a loaded storage plugin is the backend already in use.

```yaml
plugins:
  - '@matatbread/matbot-storage-copy'
```

On node and in the browser bundle. In the browser, add it by its package directory, which the bundle
fetches as it fetches any remote plugin:

```
plugin add https://raw.githubusercontent.com/MatAtBread/matbot-storage-copy/main/
```

There the storage plugins it copies between are the ones baked into the bundle (`@matatbread/matbot-browser`,
`@matatbread/matbot-storage-google-drive`), found through its import map, and `location` is always given:
the browser has no data directory to default to. `@matatbread/matbot-browser` names its stores (`matbot` is
the one the bundle boots on, any other name one of its own); Google Drive takes a folder, and asks you to
sign in if it has no fresh token.

## The `storage_copy` tool

| Action | Purpose |
|---|---|
| `copy` | Copy the current backend into `target` |
| `restore` | Copy a backup held by `from` back into the current backend (below) |
| `reconcile` | Compare the current backend with `with`, both ways, writing nothing (below) |
| `status` | Which storage plugin is in use (`current`), whether a copy or restore is running, and the last one's report, including how a switch went |

`copy` parameters:

| Parameter | Default | Meaning |
|---|---|---|
| `target` | — | The storage plugin, named as `plugins:` would name it: a package name (`@matatbread/matbot-storage-sqlite`) or a path to one |
| `location` | the installation's data directory | Where the target's store is, as that plugin understands it: a directory (filesystem, SQLite), a `.db` file (SQLite), a folder (Google Drive) |
| `conflicts` | `latest` | How an item that differs on the two sides is resolved (below) |
| `namespaces` | all | Only these namespaces. Required if the current backend cannot list its own |
| `ids` | all | Only these item ids, documents and files alike. Deletions are limited to them too. Not with `switch` |
| `files` | `true` | Copy files too |
| `deletions` | `false` | Also delete from the target what was deleted at the source since the two last agreed (below) |
| `dryRun` | `false` | Decide and report everything; write nothing |
| `switch` | `false` | Put the machine onto the target once the copy is complete (below) |

The target is found by the host's own rules, through `PluginResolver.locate` where the host offers it: in a
matbot source checkout that includes a plugin under `plugins/` named by its package name, exactly as
`plugin add` finds it, and in the browser bundle a plugin baked into it, by its package name. A node host
without `locate` gets this plugin's own lookup (the project's `node_modules`, or a path). Nothing that would
need fetching or installing is found; install it first.

It is opened through its exported `plugin.storageBackend.openAt({ location })` (matbot 0.6.1), which opens
a store of that plugin's kind at `location` and registers nothing. The plugin itself is not loaded, so none
of its `setup()` runs. A storage plugin without `openAt` has only its one instance and is refused: it is
never opened through `open`, the host's boot hook, which may mark the module as opened at boot and change
what a later `plugin add` of it does. Opening it runs that package's code with matbot's full access, so every `copy`, `restore` and `reconcile` passes through
the permission gate (`storage_copy.copy`; `storage_copy.copy-deleting` with `deletions`; `storage_copy.switch` when switching;
`storage_copy.reconcile`), keyed by the target.

**The storage in use is refused by name.** `current`, which every result carries, is the plugin the machine
reports as holding `StorageBackend` (`services.registeredBy`, matbot 0.5.4): its package name and the
specifier it was loaded by. Where `target`, `from` or `with` locates to that plugin and `location` is the
installation's data directory, the call is refused before anything is asked or opened. The same plugin at
another `location` is another backend. A location is the plugin's to interpret, so this compares it only as
written: SQLite at `<data directory>/matbot.db` is the store in use under another name, which the probe catches. A copy's probes catch two names for one medium that this cannot see.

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

A switch is onto the target's own store, at the data directory: the plugin, once added, opens that, whatever
`location` a copy went to. So a switch takes no other `location`, and in the browser bundle, which has no
data directory, there is no switch: copy, then add the plugin set to the same place (Drive's setup asks for
its folder), and copy once more on the new storage from the old (`restore` from it), since what was written
between the copy and the add is only in the old.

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

## Reconciling

`reconcile` reads both backends and both ledgers and reports, per namespace and for files:

| Field | Meaning |
|---|---|
| `same` | How many items match |
| `here.new` / `.changed` / `.deleted` | Changed in the storage in use since the two last agreed. A `copy` would carry them there |
| `there.new` / `.changed` / `.deleted` | Changed in the other since. A `restore` would bring them here |
| `both` | Changed on both sides, or deleted on one and changed on the other |
| `unsynced.newerHere` / `.newerThere` / `.undated` | Different, with no record of the two ever agreeing, split by whose `updatedAt` is later |
| `latest.copy` / `latest.restore` | What each direction would `write`, `delete` (with `deletions: true`) and leave as a `conflict`, under `conflicts: 'latest'` |

Each list carries the count and up to 20 items, each with its `updatedAt` on either side (files have
none). `toLevel` puts the two `latest` lines in a sentence each. Parameters: `with` (named as `target` is),
`location`, `namespaces`, `ids`, `files`.

With `ids`, only those items are read (by `get`, not by scanning a namespace), and the report is about them
alone. Each namespace holding any of them carries `documents`, one entry per id:

| Field | Meaning |
|---|---|
| `here` / `there` | `{ doc, elided? }` as that side holds it, or `null` where it has none. A file's `doc` is its metadata, never its bytes |
| `differs` | Where both sides hold a document: the top-level fields whose content differs, compared as the content hash compares them, so never `version` |

A document whose JSON is over 64KB comes back without its fields over 2KB, each named in `elided` with its
size, so a long session still shows its title and whether its `messages` differ. It is asked under
`storage_copy.reconcile`, as any reconcile is.

### Never agreed

An item that differs on two backends with no record of their agreeing (`unsynced`) can be ordered only by
`updatedAt`. Where neither side has one, or both have the same one (a field changed without the time being
moved on, as a job's `lastRun` is), it is `undated`, and stays so: `copy` under `latest` reports it a
conflict and records nothing, and `dest` keeps the receiving side's without recording anything either.
Only writing one side over the other says the two agreed. So settle each such item once, with `ids` and
`conflicts: 'source'`, by `copy` (this side's wins) or `restore` (the backup's). From then on a change on
either side is a change since they agreed, and `latest` takes it.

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

## Why it is this way

The decisions behind the behaviour, so that the surprising parts have a reason on record. Dated where
they were decided.

**Copy is the default; a switch is asked as `plugin add`** (2026-12-05). Models read "move my data to X"
as "switch to X", and a switch nobody was asked about can only be undone by a restart. So `switch` is
off unless the person explicitly asks to change the storage the machine runs on, and where a `plugin`
tool exists the only way to switch is through its `add`, whose permission prompt is the question.

**Only what the backend in use shows the caller** (2026-12-05). Profiles (per-principal partitions) are
optional and designed to be transparent to consumers, so this plugin does not know about them. It never
reaches past the store interfaces into a medium (a directory, a SQLite file, OPFS, a remote database).
Whether one principal may read another's data is the deployment's question, answered by an auth proxy or
the medium itself, and a plugin has no defined way to ask it, so copying another principal's data has no
safe definition. Each principal backs up and restores their own. A whole-installation backup is a
storage-level job.

**A ledger in each backend, per peer** (2026-12-05). A content hash says whether two copies are equal,
not which side changed. The ledger records what both held when they last agreed, so `latest` can tell
without an `updatedAt` (settings and files have none). Both directions' ledgers are read and the later
wins, so the first copy back to where data came from has a baseline; before, it found a conflict in every
item without a time.

**`deletions` is off by default, and gated separately** (2026-12-05). A copy that deletes can lose data a
plain copy cannot, so it is asked for explicitly, and a standing answer for copies does not cover it
(`copy-deleting`, `restore-deleting`).

**Restore defaults to `conflicts: 'source'` and `deletions: false`** (2026-12-05). Asking to
restore means the backup's content should come back, so the backup wins where items differ. Deleting is
the one thing a restore cannot undo, so it stays opt-in. A restore has no `switch`: the machine is
already on the backend being written.

**A restore writes through the machine's stores, not the backend's** (2026-12-05). That way a write is
checked against a storage swap like any other, a session write is announced on the bus, and the machine's
rules about which namespaces a plugin may open still apply (see settings, below).

**A session with a turn running is skipped and reported `busy`** (2026-12-05). A turn works on a copy of
its session and writes it back whole when it ends. A restore written under it would be undone by that
write-back, and one queued behind it (as `SessionRunner.write` does) would land after the turn and,
under `source`, erase that turn. The conversation running the restore is always in a turn, so it is
always busy: restore it from another conversation. The write the runner deferred is cancelled before it
can start.

**`settings` is never restored** (2026-12-05). It holds every plugin's settings, including the
permission gate's standing answers, which is why the machine refuses a plugin that namespace. A backup's
`settings` restored would grant whatever the backup had allowed (an "always allow `plugin.add`", say) with
nobody asked. A copy does carry `settings` into a backup, which grants nothing. To bring settings back,
restart on the backup's storage.

**`profile-registry` only when named** (2026-12-05). It records which partitions exist and whose they
are, which is not something to overwrite as a side effect of restoring data, and the profiles backend
reads it only when it opens, so a restored registry takes effect only at restart.

**Plugins are told to re-read through `mounted.invalidate`, not a re-register** (2026-12-05). Plugins
that cache the storage at start (stored functions, skills) rebuild on a `StorageBackend` remount. A
restore swaps nothing, so none happens. Registering the same backend again is a no-op in core (a swap to
the current backend returns early), and registering a wrapper would close the live backend and make this
plugin own the registration, reverting the machine to its boot backend when it is unloaded. So matbot
0.5.4 added `services.mounted.invalidate(key)`, a remount without a swap. On an older host the result says
which plugins need a restart.

**`current` comes from core, not from looking** (2026-12-06). A model asked which backend was in use
went by which database file had been written most recently, then named the wrong plugin as the copy target.
`plugin list` had badged both storage plugins with `StorageBackend` (the one opened at boot and the one
that displaced it), so nothing it could see said otherwise. The answer was in core's registry and exposed
nowhere, so matbot 0.5.4 added `services.registeredBy(key)`, `displaced` in `plugin list`, and
`about_matbot`'s `services`. storage-copy reports it and refuses the plugin in use as a target by name. It
reads `registeredBy` structurally and omits `current` on an older host rather than guessing.

**On node and in the browser, one package** (2026-12-18). Backing a browser's own storage up to Google
Drive is the browser's job, so the plugin runs there too. Everything but finding a target on disk was already
runtime-neutral but the hash: node:crypto is Node's, and WebCrypto's digest neither streams a file nor answers
synchronously. So the SHA-256 is plain TypeScript, incremental like node:crypto's and giving the same digest,
so ledgers written before still match; and the Node lookup is a module of its own, imported only when a
target is a file or the host cannot locate one, which a browser never asks for. A static `node:` import
anywhere else would stop the bundle loading the plugin at all, which a test guards.

**A target is opened by `openAt`, never `open`; `dataDir` became `location`** (2026-12-18, matbot #131).
`open` is the host's boot hook. It took only a directory, and a backend may mark its module as opened at
boot there: storage-profiles did, so a copy into profiles made a later `plugin add` of it skip installing
itself and a switch onto it never land. `openAt({ location })` is the contract for a second store: it
changes nothing in the module, and its absence says the plugin has only its one instance, so the target is
refused rather than opened the boot way. `location` is the plugin's to interpret (a SQLite file, a Drive
folder), which a directory could not say.

**`reconcile` is a report, not a third policy** (2026-12-06). It classifies each item by the same three
hashes `decide` uses, and counts what `copy` and `restore` would do under `latest` by calling `decide`
itself, so its numbers are what a run would do, not an approximation of it. It writes nothing, not even
an identity, so a pair never copied between has no baseline and everything that differs is `unsynced`.
Opening the other backend may still create files, as a dry run's does, and runs its package, so it is
gated (`storage_copy.reconcile`). It reads `settings` like any other namespace: only writing a backup's
`settings` back is dangerous, and that is restore's rule.

**`ids` on `reconcile` returns documents, under the same gate** (2026-12-06). A UI showing what differs
had read each item through its own namespace's tool, which reads the storage in use only: an item that
existed only in the backup showed nothing, and one changed in the backup showed this side's copy under a
heading about the other. The documents are returned only for ids named, since the report itself can list
thousands of items. Which fields differ is computed here, from the same canonical form the content hash
uses, so the answer agrees with the classification, and a caller does not have to reproduce it. The gate
is reconcile's own, because what it asks about is the other plugin's package being run, which is the same
act, and the data is the person's own.

**A restore is refused in a background job** (2026-12-05). A job's process has its own session runner
and none of its parent's turns, and what it announces stays in its own process, so the machine it
reports to would neither see the writes safely nor reload.

## Development

```sh
npm install
npm run typecheck
npm test
```
