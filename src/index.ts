import { PLUGIN_API_VERSION, currentPrincipal, invokeTool, onContextQuiesce, refusalMessage, runAs, toolResult } from '@matatbread/matbot-plugin-api';
import type {
  MatbotMachine, MatbotPluginSpec, Principal, StorageBackend, Store, Tool, ToolContext, ToolContract, ToolEvent, ToolResultOf,
} from '@matatbread/matbot-plugin-api';
import type { ConflictPolicy } from './decide.ts';
import { complete, move, pin, SameMediumError, type MoveReport, type Source } from './move.ts';
import { reconcile, type ReconcileReport } from './reconcile.ts';
import { locateTarget, openTarget, type HostLocate, type LocatedTarget } from './target.ts';

export type { ConflictPolicy } from './decide.ts';
export type { MoveReport, NamespaceReport, FilesReport, Tally, Sample } from './move.ts';
export type { ReconcileReport, ReconcileTally, NamespaceReconcile, FilesReconcile, Item, Items, Moved, Outcomes, Pair, Shown } from './reconcile.ts';

declare module '@matatbread/matbot-plugin-api' {
  interface ToolContracts {
    storage_copy:
      | ToolContract<MoveResult, {
          action: 'copy'; target: string; location?: string; conflicts?: ConflictPolicy;
          namespaces?: string[]; ids?: string[]; files?: boolean; deletions?: boolean; dryRun?: boolean; switch?: boolean;
        }>
      | ToolContract<RestoreResult, {
          action: 'restore'; from: string; location?: string; conflicts?: ConflictPolicy;
          namespaces?: string[]; ids?: string[]; files?: boolean; deletions?: boolean; dryRun?: boolean;
        }>
      | ToolContract<ReconcileResult, {
          action: 'reconcile'; with: string; location?: string; namespaces?: string[]; ids?: string[]; files?: boolean;
        }>
      | ToolContract<{ running: boolean; current?: Current; last?: MoveResult | RestoreResult }, { action: 'status' }>;
  }
  // Full gate ids (<tool>.<gate>), each with the plugin location it acts on as its subject's parts, as
  // matbot 0.6.2 asks them: ctx.gate takes the whole id, never a suffix, and a subject is parts.
  interface PermissionGates {
    /** Copy everything of the storage in use into the target plugin's store at the subject's path. */
    'storage_copy.copy':             { path: string };
    /** A copy that also deletes from the target what was deleted here. */
    'storage_copy.copy-deleting':    { path: string };
    /** Copy, then switch the machine onto the target. */
    'storage_copy.switch':           { path: string };
    /** Restore from the backup in the target plugin's store at the subject's path. */
    'storage_copy.restore':          { path: string };
    /** A restore that also deletes here what the backup no longer holds. */
    'storage_copy.restore-deleting': { path: string };
    /** Compare the storage in use with the target plugin's store at the subject's path, both ways. */
    'storage_copy.reconcile':        { path: string };
  }
}

/**
 * What a switch came to. `scheduled` is all the move call itself can say: the swap is made at the
 * machine's next quiescent edge, which is after the turn that asked for it has finished. `status`
 * reports the rest.
 *
 * `declined` is a copy and no switch: adding the target to the configuration was refused, or failed, and a
 * switch that a restart would quietly undo is not one to make — everything written after it would be left
 * behind on the target.
 */
export type SwitchState =
  | { state: 'scheduled'; by: SwitchedBy; temporary?: string }
  | { state: 'refused';   reason: string }
  | { state: 'declined';  reason: string }
  | { state: 'switched';  by: SwitchedBy; catchUp: MoveReport; catchUpMs: number; temporary?: string; problem?: string }
  | { state: 'abandoned'; reason: string; catchUp?: MoveReport };

/**
 * Whose registration the machine ends up on. `plugin`: the target was added to the configuration with the
 * host's `plugin` tool, in the move's own turn, and its own setup registered its backend — so the switch
 * survives a restart and does not depend on storage-copy staying loaded. `storage-copy`: storage-copy registered the
 * backend it copied into, which lasts until restart (`temporary` says why it came to that).
 */
export type SwitchedBy = 'plugin' | 'storage-copy';

/**
 * The storage plugin in use, as the host's registry reports it: its package name and the specifier it was
 * loaded by, either of which names it as a `target` or `from`; `'host'` when the host's own backend is in
 * use. Absent on a host that cannot say (before matbot 0.5.4).
 */
export type Current = { plugin: string; specifier: string } | 'host';

export interface ReconcileResult extends ReconcileReport {
  with:      string;
  location:  string;
  principal: string;
  current?:  Current;
}

export interface MoveResult extends MoveReport {
  target:    string;
  location:  string;
  /** Who ran the move: what was copied is what the backend showed this principal. */
  principal: string;
  current?:  Current;
  switch?:   SwitchState;
}

export interface RestoreResult extends MoveReport {
  from:      string;
  location:  string;
  /** Who ran the restore: what was written is what the backend in use shows this principal. */
  principal: string;
  current?:  Current;
  /**
   * Whether the plugins that read the storage once, at start, were told to read it again. `reloaded`
   * when something was written and the host could be told; otherwise what has to happen instead.
   */
  reload:    'reloaded' | 'nothing written' | string;
}

type StorageCopyAction =
  | { action: 'copy'; target: string; location?: string; conflicts?: ConflictPolicy; namespaces?: string[]; ids?: string[]; files?: boolean; deletions?: boolean; dryRun?: boolean; switch?: boolean }
  | { action: 'restore'; from: string; location?: string; conflicts?: ConflictPolicy; namespaces?: string[]; ids?: string[]; files?: boolean; deletions?: boolean; dryRun?: boolean }
  | { action: 'reconcile'; with: string; location?: string; namespaces?: string[]; ids?: string[]; files?: boolean }
  | { action: 'status' };

let machine: MatbotMachine | undefined;
// One at a time: two moves into one target would race each other's ledger, and a scheduled switch holds
// this until it has landed or been abandoned.
let running = false;
let last: MoveResult | RestoreResult | undefined;
let pendingSwitch: { cancel: () => void; target: StorageBackend } | undefined;

const POLICIES: readonly ConflictPolicy[] = ['latest', 'source', 'dest'];

// The barrier a flusher runs behind is bounded (2s in plugin-api's context-switch): past that, entrants are
// let in with a warning, and a write one makes to the old backend after the catch-up read it is not in the
// target. Said, because it is otherwise silent.
const BARRIER_MS = 2_000;

async function* drain(source: Source, target: Source, opts: Parameters<typeof move>[2]): AsyncGenerator<ToolEvent<never>, MoveReport> {
  for await (const ev of move(source, target, opts)) {
    if (ev.type === 'done') return ev.report;
    yield { type: 'progress', pct: ev.pct, message: ev.message };
  }
  throw new Error('the move ended without a report');
}

async function closeQuietly(target: StorageBackend): Promise<void> {
  try { await target.close?.(); }
  catch (e) { console.error('[storage-copy] closing the target backend:', e instanceof Error ? e.message : e); }
}

async function catchUp(source: Source, target: StorageBackend, opts: Parameters<typeof move>[2]): Promise<{ report?: MoveReport; ms: number; problem?: string }> {
  const started = Date.now();
  let report: MoveReport | undefined;
  for await (const ev of move(source, target, opts)) if (ev.type === 'done') report = ev.report;
  const ms = Date.now() - started;
  if (ms > BARRIER_MS) {
    console.warn(`[storage-copy] the catch-up pass took ${ms}ms, longer than the machine's entry barrier; a write made to the old ` +
                 `backend in the last ${ms - BARRIER_MS}ms of it may not be in the new one. To be sure, restart on the old ` +
                 `backend and copy again: a copy only ever reads the backend in use.`);
  }
  const problem = report === undefined ? 'the catch-up pass produced no report' : complete(report);
  return { ...(report !== undefined ? { report } : {}), ms, ...(problem !== undefined ? { problem: `catch-up: ${problem}` } : {}) };
}

function settle(): void {
  pendingSwitch = undefined;
  running = false;
}

/**
 * At the quiescent edge, when storage-copy makes the switch itself: a last pass for whatever was written after
 * the move read it, then the swap. A flusher that is still settling bars entry to the machine, and the
 * `register` it makes stages a swap that the very next sweep applies before anyone parked at the barrier is
 * let in — so nothing is written to the old backend between the catch-up and the swap, within the
 * barrier's bound.
 */
async function switchOver(m: MatbotMachine, source: Source, target: StorageBackend, result: MoveResult, opts: Parameters<typeof move>[2],
                          temporary: string): Promise<void> {
  try {
    const c = await catchUp(source, target, opts);
    if (c.problem !== undefined || c.report === undefined) {
      result.switch = { state: 'abandoned', reason: c.problem ?? 'the catch-up pass produced no report', ...(c.report !== undefined ? { catchUp: c.report } : {}) };
      await closeQuietly(target);
      return;
    }
    await m.register('StorageBackend', target);
    result.switch = { state: 'switched', by: 'storage-copy', catchUp: c.report, catchUpMs: c.ms, temporary };
  } catch (e) {
    result.switch = { state: 'abandoned', reason: e instanceof Error ? e.message : String(e) };
    await closeQuietly(target);
  } finally {
    settle();
  }
}

/**
 * At the quiescent edge, when the target's own plugin makes the switch: adding it staged its backend, which
 * the host swaps in as the LAST work of this edge, once this pass has settled — so the catch-up reads the
 * outgoing backend while it is still open. The swap is the plugin's and goes ahead whatever this finds; a
 * problem is reported, not acted on. The copy storage-copy opened is closed, the plugin having its own.
 */
async function catchUpForPlugin(m: MatbotMachine, source: Source, target: StorageBackend, result: MoveResult, opts: Parameters<typeof move>[2],
                                added: string): Promise<void> {
  let c: Awaited<ReturnType<typeof catchUp>> | undefined;
  let failed: string | undefined;
  try { c = await catchUp(source, target, opts); }
  catch (e) { failed = e instanceof Error ? e.message : String(e); }
  await closeQuietly(target);
  // Registered while this edge is settling, so it runs at the sweep that follows, after the swap: the
  // place to see whether one happened. A plugin that was already configured stages nothing.
  onContextQuiesce(un => {
    un();
    try {
      if (m.StorageBackend?.fileStore === source.fileStore) {
        result.switch = { state: 'abandoned', reason: `the plugin tool answered "${added}", but no storage backend of its own came into force, so this machine stays where it was.` };
      } else if (failed !== undefined || c?.report === undefined) {
        result.switch = { state: 'abandoned', reason: `switched to the added plugin, but its catch-up pass failed: ${failed ?? 'no report'}. Move again from a restart on the old backend to be sure nothing was missed.` };
      } else {
        result.switch = { state: 'switched', by: 'plugin', catchUp: c.report, catchUpMs: c.ms, ...(c.problem !== undefined ? { problem: c.problem } : {}) };
      }
    } finally {
      settle();
    }
  });
}

/**
 * The storage in use, as a restore writes it: through the machine's stores, never the backend's own, so
 * a write is checked against a swap like any other (and a session write is announced), and a namespace
 * the machine keeps from plugins (settings) cannot be opened. Read through the same stores, so the
 * decision and the write see one thing.
 */
function live(m: MatbotMachine, backend: StorageBackend): Source {
  return {
    createStore: <T extends { id: string; version: string }>(ns: string): Store<T> =>
      (ns === 'sessions' && m.sessions !== undefined ? m.sessions : m.createStore<T>(ns)) as Store<T>,
    fileStore:  backend.fileStore,
    namespaces: backend.namespaces?.bind(backend),
  };
}

/**
 * A session is written by its runner, between its turns: a turn writes its session back whole when it
 * ends, so a restore landing under one would be undone, and one queued behind it would undo the turn —
 * the conversation asking for the restore among them. So a session with a turn in progress is left alone
 * and reported busy: the write the runner deferred is cancelled before it can start.
 */
function sessionsByRunner(m: MatbotMachine): Parameters<typeof move>[2]['serialise'] {
  const run = m.run;
  if (run === undefined) return undefined;
  return async (ns, id, work) => {
    if (ns !== 'sessions') { await work(); return 'ran'; }
    let cancelled = false;
    const w = run.write(id, async () => { if (!cancelled) await work(); return true; }, `storage_copy: restoring session ${id} lost every attempt`);
    if (w.deferred) { cancelled = true; return 'busy'; }
    await w.done;
    return 'ran';
  };
}

// Read structurally: `registeredBy` is newer than this plugin's peer range.
function currentOf(m: MatbotMachine): Current | undefined {
  return (m as { registeredBy?: (key: 'StorageBackend') => Current | undefined }).registeredBy?.('StorageBackend');
}

/**
 * Why `located` at `location` is the storage in use, said before anything is opened; undefined if it is
 * not, or the host cannot say. The same plugin at another location is another backend. A location is the
 * backend's to interpret, so this compares it with the data directory only as written; the probe `move`
 * writes catches two names for one medium that this cannot see.
 */
async function inUse(m: MatbotMachine, located: LocatedTarget, location: string, current: Current | undefined,
                     hostLocate: HostLocate | undefined): Promise<string | undefined> {
  if (current === undefined || current === 'host' || location !== m.dataDir) return undefined;
  let path: string | undefined;
  try { path = (await locateTarget(current.specifier, m.projectDir, hostLocate)).path; } catch { return undefined; }
  return path === located.path
    ? `"${located.spec}" is the storage in use (${current.plugin}, at ${location}). Name another storage plugin, or another location.`
    : undefined;
}

function scopeOf(ids: readonly string[] | undefined, namespaces: readonly string[] | undefined): string {
  return ids !== undefined ? `${ids.length} named item(s)` : namespaces !== undefined ? `the namespaces ${namespaces.join(', ')}` : 'all stored data';
}

const PROFILE_REGISTRY = 'profile-registry';

function notRestored(ns: string, named: boolean): string | undefined {
  // The machine refuses a plugin this namespace, and a restore must not be the way round it: it holds every
  // plugin's settings, the permission gate's standing answers among them, so a backup's would be granted.
  if (ns.toLowerCase() === 'settings') return 'every plugin\'s settings, the permission gate\'s standing answers among them; no plugin may write them';
  if (!/^[\w-]+$/.test(ns)) return 'not a name the machine opens a store under';
  if (ns === PROFILE_REGISTRY && !named) return 'which partitions exist and who they belong to; restored only when named in namespaces';
  return undefined;
}

/** Ask the plugins that cached the storage at start to read it again: the restore swapped nothing, so nothing else will. */
function reloadAfter(m: MatbotMachine, report: MoveReport): string {
  const parts = [...report.namespaces, ...('skipped' in report.files ? [] : [report.files])];
  if (report.dryRun || parts.every(t => t.copied === 0 && t.deleted === 0)) return 'nothing written';
  // Newer than this plugin's peer range, so read structurally.
  const invalidate = (m.mounted as { invalidate?: (key: 'StorageBackend') => void }).invalidate;
  const registry = report.namespaces.some(n => n.namespace === PROFILE_REGISTRY && (n.copied > 0 || n.deleted > 0))
    ? ' The profiles backend reads its registry when it opens, so restart for restored profiles to take effect.' : '';
  if (invalidate === undefined) {
    return 'This host cannot be told the storage changed, so plugins that read it at start (stored functions, skills) ' +
           'show what they read then until a restart.' + registry;
  }
  invalidate.call(m.mounted, 'StorageBackend');
  return 'reloaded' + (registry !== '' ? `.${registry}` : '');
}

const description = `Copy stored data between the storage this machine uses and another storage plugin's backend, in either direction: every document namespace and every file the storage in use shows whoever runs this.

Choose by what the person wants:
- Back up, staying where we are: action copy, target. What "copy", "export", "back up", "move" or "migrate my data to X" asks for. Run again to update the backup; only what changed is copied. For an exact mirror add conflicts: source and deletions: true.
- Move onto a new backend: action copy, target, switch: true. Copies, then the machine runs on the target from then on. Only when the person explicitly asks to change the storage this machine runs on ("switch storage to X", "run on X from now on"); moving data to X does not say it. When unsure, copy without switch: a later switch copies only what changed, whereas a switch cannot be taken back without the person.
- Restore from a backup: action restore, from. Writes the backup back into the storage in use; where an item differs the backup's copy wins, and nothing is deleted unless deletions: true. ids restores just those items, e.g. one deleted session or file.
- Settle items the two disagree on, one side at a time: copy (this side wins) or restore (the backup's wins) with ids and conflicts: source. Once written, the two have agreed, so later changes to either are ordered by latest.
- Merge two backends: copy, then restore, both with conflicts: latest. Each side gets what changed on the other since they last agreed; what changed on both is reported as a conflict. deletions: true carries deletions both ways.
- Fill in what is missing without overwriting anything: conflicts: dest.
- See how the two differ, both ways, before choosing: action reconcile, with. Writes nothing to either. Reports, per namespace and for files, what changed on each side since the two last agreed (new, changed, deleted, with each side's updatedAt), what changed on both, what differs with no record of their ever agreeing, and what copy and restore under latest would each do (toLevel). With ids it reads only those items and returns both sides' documents (documents, per namespace: here, there, and the top-level fields that differ); large fields of a large document are left out and named in elided.
- Preview any one of these: dryRun: true.
- Which storage is in use: action status (current names its plugin; 'host' is the machine's own). Every result reports it too. Never judge it by which files look recently written; and copy, restore and reconcile refuse the storage in use by name.

target (copy) / from (restore) / with (reconcile): the other storage plugin, as named under plugins: (a package name such as @matatbread/matbot-storage-sqlite, or a path). It need not be loaded, and usually is not. location: where that plugin's store is, in the plugin's own terms (a directory for the filesystem and SQLite plugins, or a .db file for SQLite; a folder for Google Drive); defaults to this installation's data directory. A plugin that cannot open a store at a location of its own is refused. namespaces: only these namespaces.

Items are compared by content hash; one already matching is never rewritten. Where the two sides differ, conflicts decides ("from" is the side read, "into" the side written):
- latest (copy's default): the side that changed since the two last agreed wins, whichever direction that copy went; where both did, the newer updatedAt; otherwise left alone and reported as a conflict.
- source (restore's default): the side read from wins.
- dest: the side written into keeps its copy, and anything it deleted stays deleted; only items it never had are added.
deletions (default false): also delete from the side written into what the other has deleted since the two last agreed (under latest, only if it has not changed since). Without it such items are only counted (goneFromSource). Only source brings back an item deleted on the side written into.

Restore never writes settings (they hold permission answers), and profile-registry only when named. A session with a turn running, this conversation always, is skipped and reported busy: restore it from another conversation. Plugins that read the storage at start reload it once the turn ends.

switch: onto the target's own store at the data directory, so it takes no location (and there is none in the browser). storage_copy adds the target with the plugin tool itself, which asks the person, and switches only if that is accepted; declined, it is a copy and the machine stays where it is. Never call the plugin tool to add the target yourself, before or after. The swap happens once the current turn has finished, after a final catch-up pass, and only if nothing failed or was left in conflict. A host with no plugin tool has no configuration to keep a switch in, and there it lasts until restart. status reports how it went.`;

const storageCopyTool: Tool<ToolResultOf<'storage_copy'>> = {
  name: 'storage_copy',
  description,
  inputSchema: {
    type: 'object',
    required: ['action'],
    properties: {
      action:     { type: 'string', enum: ['copy', 'restore', 'reconcile', 'status'] },
      target:     { type: 'string', description: 'copy: the storage plugin to copy into: a package name or a path.' },
      from:       { type: 'string', description: 'restore: the storage plugin holding the backup: a package name or a path.' },
      with:       { type: 'string', description: 'reconcile: the storage plugin to compare with: a package name or a path.' },
      ids:        { type: 'array', items: { type: 'string' }, description: 'Only these item ids, documents and files. restore: e.g. one session to bring back. copy: e.g. one item to settle in this side\'s favour. reconcile: also return both sides\' documents.' },
      location:   { type: 'string', description: 'Where the other storage plugin\'s store is, as that plugin understands it: a directory (filesystem, SQLite), a .db file (SQLite), a folder (Google Drive). Defaults to this installation\'s data directory.' },
      conflicts:  { type: 'string', enum: [...POLICIES], description: 'How to resolve an item whose content differs on the two sides. Default latest for copy, source for restore.' },
      namespaces: { type: 'array', items: { type: 'string' }, description: 'Only these document namespaces. Required when the current backend cannot list its own.' },
      files:      { type: 'boolean', description: 'Copy files as well as documents. Default true; a switch requires it.' },
      deletions:  { type: 'boolean', description: 'Also delete from the side written into what was deleted on the other since the two last agreed. Default false.' },
      dryRun:     { type: 'boolean', description: 'Report what would be copied, and write nothing.' },
      switch:     { type: 'boolean', description: 'Default false: copy only, and the machine stays on its current storage. true only when the person explicitly asked to change this machine\'s storage to the target, not merely to move or copy data there.' },
    },
  },
  executor: {
    async *execute(input: unknown, ctx: ToolContext): AsyncIterable<ToolEvent<ToolResultOf<'storage_copy'>>> {
      const act = input as StorageCopyAction;
      const m = machine;
      if (m === undefined) { yield { type: 'error', message: 'storage-copy is not set up.', failure: 'unavailable' }; return; }

      switch (act.action) {
        case 'status':
          {
            const current = currentOf(m);
            yield { type: 'result', value: { running, ...(current !== undefined ? { current } : {}), ...(last !== undefined ? { last } : {}) } };
          }
          return;

        case 'copy': {
          const conflicts = act.conflicts ?? 'latest';
          if (!POLICIES.includes(conflicts)) { yield { type: 'error', message: `conflicts must be one of ${POLICIES.join(', ')}.`, failure: 'invalid' }; return; }
          const location = act.location ?? m.dataDir;
          if (location === undefined) { yield { type: 'error', message: 'This host names no data directory, so pass location for the target.', failure: 'invalid' }; return; }
          const files = act.files ?? true;
          const dryRun = act.dryRun === true;
          if (act.switch === true) {
            if (dryRun) { yield { type: 'error', message: 'A dry run cannot switch.', failure: 'invalid' }; return; }
            if (!files) { yield { type: 'error', message: 'A switch needs files copied too, or the machine would come up without its attachments.', failure: 'invalid' }; return; }
            if (act.ids !== undefined) { yield { type: 'error', message: 'A switch copies everything, so it takes no ids.', failure: 'invalid' }; return; }
            // A switch adds the plugin, whose setup opens its own store (the data directory, a folder it keeps), not
            // the one at `location`: the machine would land somewhere other than where the copy went.
            if (location !== m.dataDir) {
              yield { type: 'error', message: `A switch adds the target plugin, which then opens its own store${m.dataDir !== undefined ? ` (at ${m.dataDir})` : ''}, not one at "${location}", so it takes no location. Copy to the location without switch.`, failure: 'invalid' };
              return;
            }
            if (m.isSubAgent()) { yield { type: 'error', message: 'A background job cannot switch storage: only its own process would move.', failure: 'denied' }; return; }
          }
          if (running) { yield { type: 'error', message: 'A copy is already running, or a switch is waiting for the machine to go quiet. See status.', failure: 'unavailable' }; return; }
          const source = m.StorageBackend;
          if (source === undefined) { yield { type: 'error', message: 'There is no storage backend in use to copy from.', failure: 'unavailable' }; return; }

          let located: LocatedTarget;
          // `locate` is newer than this plugin's peer range, so it is read structurally.
          const hostLocate = (m.resolver as { locate?: HostLocate } | undefined)?.locate;
          try { located = await locateTarget(act.target, m.projectDir, hostLocate?.bind(m.resolver)); }
          catch (e) { yield { type: 'error', message: e instanceof Error ? e.message : String(e), failure: 'invalid' }; return; }
          const current = currentOf(m);
          const clash = await inUse(m, located, location, current, hostLocate?.bind(m.resolver));
          if (clash !== undefined) { yield { type: 'error', message: clash, failure: 'invalid' }; return; }

          // Keyed by the file that would run, so every spelling of one package is one question and one
          // standing answer, and a different package that merely shares a name is a different one.
          const named = located.spec === located.path ? `**${located.path}**` : `**"${located.spec}"** (${located.path})`;
          // Deleting is its own gate, so a standing answer for copies does not stand for one that deletes.
          const deleting = act.deletions === true && !dryRun;
          const scope = scopeOf(act.ids, act.namespaces);
          const decision = await ctx.gate({
            gate:     act.switch === true ? 'storage_copy.switch' : deleting ? 'storage_copy.copy-deleting' : 'storage_copy.copy',
            subject:  { path: located.path },
            label:    (dryRun ? `Compare ${scope} with the storage plugin ${named}` :
                       `Copy ${scope} into the storage plugin ${named}`) +
                      ` (at ${location})?` +
                      (deleting ? ' What has been deleted here since the two last agreed is deleted there too.' : '') +
                      ` Its package is loaded to do it, with matbot's full access.` +
                      (act.switch !== true ? '' : m.tools.resolve('plugin') !== undefined ? ' Switching onto it is asked next, as adding the plugin.'
                        : ' This machine is then switched onto it until restart.'),
            fallback: false,
          });
          if (!decision.allowed) { yield { type: 'error', message: refusalMessage(decision), failure: 'denied' }; return; }

          running = true;
          let target: StorageBackend | undefined;
          let handedOver = false;
          try {
            // Pinned before anything awaits, so the whole move reads one backend.
            const pinned = pin(source);
            const principal: Principal = currentPrincipal();
            target = await openTarget(located, location);
            const opts = { conflicts, dryRun, files, deletions: act.deletions === true, namespaces: act.namespaces, ids: act.ids, signal: ctx.signal };
            const report = yield* drain(pinned, target, opts);
            const result: MoveResult = { ...report, target: act.target, location, principal: principal.id, ...(current !== undefined ? { current } : {}) };
            last = result;

            if (act.switch === true) {
              const reason = complete(report);
              if (reason !== undefined) {
                result.switch = { state: 'refused', reason };
              } else {
                const t = target;
                const edgeOpts = { ...opts, signal: undefined };
                // As the caller, so the catch-up sees what the move saw: what a backend shows may depend on
                // the identity in force, and the edge runs under whoever's release reached it.
                const atEdge = (work: () => Promise<void>): void => {
                  const cancel = onContextQuiesce(un => { un(); return runAs(principal, work); });
                  pendingSwitch = { cancel, target: t };
                  handedOver = true;
                };
                // A switch nobody is asked about could not be taken back without a restart, so where a configuration
                // can keep one, the add — and its question to the person — is the only way to switch. A host with no
                // plugin tool (an embedder) has no configuration to keep it in.
                const temporary = m.tools.resolve('plugin') === undefined ? 'this host has no plugin tool to add it to the configuration with' : undefined;
                if (temporary !== undefined) {
                  result.switch = { state: 'scheduled', by: 'storage-copy', temporary };
                  atEdge(() => switchOver(m, pinned, t, result, edgeOpts, temporary));
                } else {
                  // Asked here, in the turn, where the person who asked for the move can answer — and before
                  // anything is scheduled, so a refusal leaves nothing to undo.
                  yield { type: 'progress', pct: 100, message: `Copied. Adding ${act.target} to the configuration, to switch onto it.` };
                  let added: string | undefined;
                  let declined: string | undefined;
                  try {
                    const r = await toolResult(invokeTool(m, 'plugin', { action: 'add', specifier: act.target }, ctx));
                    added = typeof r === 'object' && r !== null && 'message' in r ? String((r as { message: unknown }).message) : JSON.stringify(r);
                  } catch (e) {
                    declined = e instanceof Error ? e.message : String(e);
                  }
                  if (declined !== undefined || added === undefined) {
                    result.switch = { state: 'declined', reason: `adding the plugin did not go ahead (${declined ?? 'no answer'}), so this machine stays on its current storage. The copy stands, and a later copy brings over only what changed.` };
                  } else {
                    const a = added;
                    result.switch = { state: 'scheduled', by: 'plugin' };
                    atEdge(() => catchUpForPlugin(m, pinned, t, result, edgeOpts, a));
                  }
                }
              }
            }
            yield { type: 'result', value: result };
          } catch (e) {
            yield {
              type: 'error',
              message: e instanceof Error ? e.message : String(e),
              ...(e instanceof SameMediumError ? { failure: 'invalid' as const } : {}),
            };
          } finally {
            if (!handedOver) {
              running = false;
              if (target !== undefined) await closeQuietly(target);
            }
          }
          return;
        }

        case 'restore': {
          const conflicts = act.conflicts ?? 'source';
          if (!POLICIES.includes(conflicts)) { yield { type: 'error', message: `conflicts must be one of ${POLICIES.join(', ')}.`, failure: 'invalid' }; return; }
          const location = act.location ?? m.dataDir;
          if (location === undefined) { yield { type: 'error', message: 'This host names no data directory, so pass location for the backup.', failure: 'invalid' }; return; }
          // A job's process has its own runner and none of its parent's turns, and what it would announce reaches
          // only itself, so the parent would go on serving what it cached.
          if (m.isSubAgent()) { yield { type: 'error', message: 'A background job cannot restore: the machine it reports to would not see it.', failure: 'denied' }; return; }
          if (running) { yield { type: 'error', message: 'A copy or restore is already running, or a switch is waiting for the machine to go quiet. See status.', failure: 'unavailable' }; return; }
          const backend = m.StorageBackend;
          if (backend === undefined) { yield { type: 'error', message: 'There is no storage backend in use to restore into.', failure: 'unavailable' }; return; }
          const dryRun = act.dryRun === true;

          let located: LocatedTarget;
          const hostLocate = (m.resolver as { locate?: HostLocate } | undefined)?.locate;
          try { located = await locateTarget(act.from, m.projectDir, hostLocate?.bind(m.resolver)); }
          catch (e) { yield { type: 'error', message: e instanceof Error ? e.message : String(e), failure: 'invalid' }; return; }
          const current = currentOf(m);
          const clash = await inUse(m, located, location, current, hostLocate?.bind(m.resolver));
          if (clash !== undefined) { yield { type: 'error', message: clash, failure: 'invalid' }; return; }

          const named = located.spec === located.path ? `**${located.path}**` : `**"${located.spec}"** (${located.path})`;
          const deleting = act.deletions === true && !dryRun;
          const scope = scopeOf(act.ids, act.namespaces);
          const decision = await ctx.gate({
            gate:     deleting ? 'storage_copy.restore-deleting' : 'storage_copy.restore',
            subject:  { path: located.path },
            label:    (dryRun ? `Compare ${scope} with the backup in the storage plugin ${named}` :
                       `Restore ${scope} from the backup in the storage plugin ${named}`) +
                      ` (at ${location})?` +
                      (dryRun ? '' : conflicts === 'source' ? ' Where an item differs, the backup\'s copy replaces the one in use.'
                        : conflicts === 'latest' ? ' Where an item differs, the side changed since the last copy wins.' : ' Items in use are never overwritten.') +
                      (deleting ? ' What the backup no longer holds is deleted here too.' : '') +
                      ` Its package is loaded to do it, with matbot's full access.`,
            fallback: false,
          });
          if (!decision.allowed) { yield { type: 'error', message: refusalMessage(decision), failure: 'denied' }; return; }

          running = true;
          let backup: StorageBackend | undefined;
          try {
            const principal: Principal = currentPrincipal();
            backup = await openTarget(located, location);
            const report = yield* drain(backup, live(m, backend), {
              conflicts, dryRun, files: act.files ?? true, deletions: act.deletions === true,
              namespaces: act.namespaces, ids: act.ids, signal: ctx.signal,
              serialise: sessionsByRunner(m), skip: notRestored,
            });
            const result: RestoreResult = {
              ...report, from: act.from, location, principal: principal.id, ...(current !== undefined ? { current } : {}), reload: reloadAfter(m, report),
            };
            last = result;
            yield { type: 'result', value: result };
          } catch (e) {
            yield {
              type: 'error',
              message: e instanceof Error ? e.message : String(e),
              ...(e instanceof SameMediumError ? { failure: 'invalid' as const } : {}),
            };
          } finally {
            running = false;
            if (backup !== undefined) await closeQuietly(backup);
          }
          return;
        }

        case 'reconcile': {
          const location = act.location ?? m.dataDir;
          if (location === undefined) { yield { type: 'error', message: 'This host names no data directory, so pass location for the other backend.', failure: 'invalid' }; return; }
          const backend = m.StorageBackend;
          if (backend === undefined) { yield { type: 'error', message: 'There is no storage backend in use to compare.', failure: 'unavailable' }; return; }

          let located: LocatedTarget;
          const hostLocate = (m.resolver as { locate?: HostLocate } | undefined)?.locate;
          try { located = await locateTarget(act.with, m.projectDir, hostLocate?.bind(m.resolver)); }
          catch (e) { yield { type: 'error', message: e instanceof Error ? e.message : String(e), failure: 'invalid' }; return; }
          const current = currentOf(m);
          const clash = await inUse(m, located, location, current, hostLocate?.bind(m.resolver));
          if (clash !== undefined) { yield { type: 'error', message: clash, failure: 'invalid' }; return; }

          const named = located.spec === located.path ? `**${located.path}**` : `**"${located.spec}"** (${located.path})`;
          // Writes nothing, but opening the backend runs its package, which is what is asked. Returning the
          // documents named is the same act: they are this person's data, the half in use readable anyway.
          const decision = await ctx.gate({
            gate:     'storage_copy.reconcile',
            subject:  { path: located.path },
            label:    `Compare ${scopeOf(act.ids, act.namespaces)} with the storage plugin ${named} (at ${location}), both ways` +
                      (act.ids !== undefined ? ', and show both sides\' copies' : '') + `? Nothing is ` +
                      `written to either. Its package is loaded to do it, with matbot's full access.`,
            fallback: false,
          });
          if (!decision.allowed) { yield { type: 'error', message: refusalMessage(decision), failure: 'denied' }; return; }

          let other: StorageBackend | undefined;
          try {
            const principal: Principal = currentPrincipal();
            const here = pin(backend);
            other = await openTarget(located, location);
            yield { type: 'progress', pct: 0, message: `Comparing with ${act.with}.` };
            const report = await reconcile(here, other, { namespaces: act.namespaces, ids: act.ids, files: act.files ?? true, signal: ctx.signal });
            yield { type: 'result', value: { ...report, with: act.with, location, principal: principal.id, ...(current !== undefined ? { current } : {}) } };
          } catch (e) {
            yield { type: 'error', message: e instanceof Error ? e.message : String(e) };
          } finally {
            if (other !== undefined) await closeQuietly(other);
          }
          return;
        }

        default:
          yield { type: 'error', message: `Unknown action "${(act as { action: unknown }).action}". Use copy, restore, reconcile or status.`, failure: 'invalid' };
      }
    },
  },
};

export const plugin: MatbotPluginSpec = {
  apiVersion: PLUGIN_API_VERSION,
  manifest: {
    description: 'Copy, restore or compare the live storage backend\'s documents and files with another storage plugin\'s '
      + 'backend, idempotently, with a conflict policy; optionally switch the machine onto it.',
  },
  tools: [storageCopyTool],
  async setup(services: MatbotMachine): Promise<void> {
    machine = services;
  },
  async teardown(): Promise<void> {
    // A switch not yet made is withdrawn with the plugin. One storage-copy made is the registry's: unloading
    // this plugin withdraws its registration and the machine reverts to its boot backend. One the added
    // plugin made is that plugin's, and unaffected.
    const pending = pendingSwitch;
    pendingSwitch = undefined;
    if (pending !== undefined) {
      pending.cancel();
      if (last !== undefined && 'switch' in last && last.switch?.state === 'scheduled') last.switch = { state: 'abandoned', reason: 'storage-copy was unloaded before the machine went quiet' };
      running = false;
      await closeQuietly(pending.target);
    }
    machine = undefined;
  },
};
