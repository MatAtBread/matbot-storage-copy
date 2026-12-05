import { PLUGIN_API_VERSION, currentPrincipal, onContextQuiesce, refusalMessage, runAs } from '@matatbread/matbot-plugin-api';
import type {
  MatbotMachine, MatbotPluginSpec, Principal, StorageBackend, Tool, ToolContext, ToolContract, ToolEvent, ToolResultOf,
} from '@matatbread/matbot-plugin-api';
import type { ConflictPolicy } from './decide.ts';
import { complete, move, pin, SameMediumError, type MoveReport, type Source } from './move.ts';
import { locateTarget, openTarget, type HostLocate, type LocatedTarget } from './target.ts';

export type { ConflictPolicy } from './decide.ts';
export type { MoveReport, NamespaceReport, FilesReport, Tally, Sample } from './move.ts';

declare module '@matatbread/matbot-plugin-api' {
  interface ToolContracts {
    data_move:
      | ToolContract<MoveResult, {
          action: 'move'; target: string; dataDir?: string; conflicts?: ConflictPolicy;
          namespaces?: string[]; files?: boolean; dryRun?: boolean; switch?: boolean; persist?: boolean;
        }>
      | ToolContract<{ running: boolean; last?: MoveResult }, { action: 'status' }>;
  }
}

/**
 * What a switch came to. `scheduled` is all the move call itself can say: the swap is made at the
 * machine's next quiescent edge, which is after the turn that asked for it has finished. `status`
 * reports the rest.
 */
export type SwitchState =
  | { state: 'scheduled' }
  | { state: 'refused';   reason: string }
  | { state: 'switched';  catchUp: MoveReport; catchUpMs: number; persist: PersistState }
  | { state: 'abandoned'; reason: string; catchUp?: MoveReport };

/**
 * Whether the conversation was asked to keep the switch past a restart. A switch is a registration, which
 * the configuration knows nothing of, and adding the plugin to the configuration is the host's `plugin`
 * tool's to do, behind its own gate. So it is asked as a robo-submit in the conversation that asked for the
 * move: the edge has no one to put the gate's question to, and the turn the robo-submit starts does.
 */
export type PersistState =
  | { state: 'asked';     traceId?: string }
  | { state: 'off' }
  | { state: 'not-asked'; reason: string };

export interface MoveResult extends MoveReport {
  target:    string;
  dataDir:   string;
  /** Who ran the move: what was copied is what the backend showed this principal. */
  principal: string;
  switch?:   SwitchState;
}

type DataMoveAction =
  | { action: 'move'; target: string; dataDir?: string; conflicts?: ConflictPolicy; namespaces?: string[]; files?: boolean; dryRun?: boolean; switch?: boolean; persist?: boolean }
  | { action: 'status' };

let machine: MatbotMachine | undefined;
// One at a time: two moves into one target would race each other's ledger, and a scheduled switch holds
// this until it has landed or been abandoned.
let running = false;
let last: MoveResult | undefined;
let pendingSwitch: { cancel: () => void; target: StorageBackend } | undefined;

const POLICIES: readonly ConflictPolicy[] = ['latest', 'source', 'dest'];

// The barrier a flusher runs behind is bounded (2s in plugin-api's context-switch): past that, entrants are
// let in with a warning, and a write one makes to the old backend after the catch-up read it is not in the
// target. Said, because it is otherwise silent.
const BARRIER_MS = 2_000;

async function* drain(source: Source, target: StorageBackend, opts: Parameters<typeof move>[2]): AsyncGenerator<ToolEvent<never>, MoveReport> {
  for await (const ev of move(source, target, opts)) {
    if (ev.type === 'done') return ev.report;
    yield { type: 'progress', pct: ev.pct, message: ev.message };
  }
  throw new Error('the move ended without a report');
}

async function closeQuietly(target: StorageBackend): Promise<void> {
  try { await target.close?.(); }
  catch (e) { console.error('[data-move] closing the target backend:', e instanceof Error ? e.message : e); }
}

/**
 * At the quiescent edge: a last pass for whatever was written after the move read it, then the swap. A
 * flusher that is still settling bars entry to the machine, and the `register` it makes stages a swap that
 * the very next sweep applies before anyone parked at the barrier is let in — so nothing is written to the
 * old backend between the catch-up and the swap, within the barrier's bound.
 */
interface Persist { sessionId: string; specifier: string; path: string }

async function switchOver(m: MatbotMachine, source: Source, target: StorageBackend, result: MoveResult, opts: Parameters<typeof move>[2],
                          persist: Persist | undefined): Promise<void> {
  const started = Date.now();
  try {
    let catchUp: MoveReport | undefined;
    for await (const ev of move(source, target, opts)) if (ev.type === 'done') catchUp = ev.report;
    const catchUpMs = Date.now() - started;
    const reason = catchUp === undefined ? 'the catch-up pass produced no report' : complete(catchUp);
    if (reason !== undefined || catchUp === undefined) {
      result.switch = { state: 'abandoned', reason: `catch-up: ${reason}`, ...(catchUp !== undefined ? { catchUp } : {}) };
      await closeQuietly(target);
      return;
    }
    if (catchUpMs > BARRIER_MS) {
      console.warn(`[data-move] the catch-up pass took ${catchUpMs}ms, longer than the machine's entry barrier; a write made to the old ` +
                   `backend in the last ${catchUpMs - BARRIER_MS}ms of it may not be in the new one. To be sure, restart on the old ` +
                   `backend and move again: a move only ever copies out of the backend in use.`);
    }
    await m.register('StorageBackend', target);
    const switched: SwitchState & { state: 'switched' } = { state: 'switched', catchUp, catchUpMs, persist: { state: 'off' } };
    result.switch = switched;
    // Not awaited: the robo-submit's turn takes the machine, which this flusher is holding. It runs once the
    // swap staged above has applied, so on the new backend.
    if (persist !== undefined) void askToPersist(m, persist).then(state => { switched.persist = state; });
  } catch (e) {
    result.switch = { state: 'abandoned', reason: e instanceof Error ? e.message : String(e) };
    await closeQuietly(target);
  } finally {
    pendingSwitch = undefined;
    running = false;
  }
}

async function askToPersist(m: MatbotMachine, p: Persist): Promise<PersistState> {
  // A `#` session is a door (the HTTP tool endpoint), not a conversation anybody reads.
  if (p.sessionId.startsWith('#')) return { state: 'not-asked', reason: 'the move was not run from a conversation' };
  const appender = m.SessionAppender;
  if (appender === undefined) return { state: 'not-asked', reason: 'this machine cannot submit to a conversation' };
  const text =
    `This machine's storage has been switched onto the storage plugin "${p.specifier}" (${p.path}), as the data_move ` +
    `call asked. The switch lasts until matbot restarts. To keep it, add that plugin to the configuration now: call ` +
    `the plugin tool with action "add" and specifier "${p.specifier}", exactly as written here. Do not run data_move ` +
    `again. If there is no plugin tool, say that the configuration must name "${p.specifier}" as its storage plugin ` +
    `before the next restart, ahead of any other storage plugin it lists.`;
  try {
    const r = await appender.append(p.sessionId, [{
      role: 'user', mode: 'queue', from: 'data-move, after the storage switch it was asked to make',
      content: [{ type: 'text', text }],
    }]);
    return { state: 'asked', ...(r.traceId !== undefined ? { traceId: r.traceId } : {}) };
  } catch (e) {
    return { state: 'not-asked', reason: e instanceof Error ? e.message : String(e) };
  }
}

const description = `Copy the items the storage backend in use currently shows you — every document namespace and every file visible to whoever runs this — into another storage plugin's backend. Only ever reads the current backend.

target: the storage plugin, as it would be named under plugins: (a package name such as @matatbread/matbot-storage-sqlite, or a path to one). It need not be loaded, and usually is not. dataDir: where it keeps its data; defaults to this installation's.

Idempotent: items are compared by content hash, and one already matching is never rewritten, so running it again copies only what changed since. An item present on both sides with different content is resolved by conflicts:
- latest (default): the side that changed since the last move wins; where both did, the newer updatedAt; otherwise it is left alone and reported as a conflict.
- source: the current backend's copy overwrites the target's.
- dest: the target's copy is kept.
Nothing is ever deleted from the target. Files keep their ids, which session attachments depend on; a target whose file store cannot keep them gets documents only, and says so.

dryRun: report what would happen and write nothing.
switch: after copying, put the machine onto the target. It happens once the current turn has finished, after a final catch-up pass, and only if nothing failed or was left in conflict. It lasts until restart, so once it has happened this conversation is asked to add the target to the configuration with the plugin tool; persist: false leaves that out. 'status' reports how it went.`;

const dataMoveTool: Tool<ToolResultOf<'data_move'>> = {
  name: 'data_move',
  description,
  inputSchema: {
    type: 'object',
    required: ['action'],
    properties: {
      action:     { type: 'string', enum: ['move', 'status'] },
      target:     { type: 'string', description: 'The storage plugin to copy into: a package name or a path.' },
      dataDir:    { type: 'string', description: 'The directory the target keeps its data in. Defaults to this installation\'s data directory.' },
      conflicts:  { type: 'string', enum: [...POLICIES], description: 'How to resolve an item whose content differs on the two sides. Default latest.' },
      namespaces: { type: 'array', items: { type: 'string' }, description: 'Only these document namespaces. Required when the current backend cannot list its own.' },
      files:      { type: 'boolean', description: 'Copy files as well as documents. Default true; a switch requires it.' },
      dryRun:     { type: 'boolean', description: 'Report what would be copied, and write nothing.' },
      switch:     { type: 'boolean', description: 'Put the machine onto the target once the copy is complete.' },
      persist:    { type: 'boolean', description: 'With switch: once switched, ask this conversation to add the target to the configuration. Default true.' },
    },
  },
  executor: {
    async *execute(input: unknown, ctx: ToolContext): AsyncIterable<ToolEvent<ToolResultOf<'data_move'>>> {
      const act = input as DataMoveAction;
      const m = machine;
      if (m === undefined) { yield { type: 'error', message: 'data-move is not set up.', failure: 'unavailable' }; return; }

      switch (act.action) {
        case 'status':
          yield { type: 'result', value: { running, ...(last !== undefined ? { last } : {}) } };
          return;

        case 'move': {
          const conflicts = act.conflicts ?? 'latest';
          if (!POLICIES.includes(conflicts)) { yield { type: 'error', message: `conflicts must be one of ${POLICIES.join(', ')}.`, failure: 'invalid' }; return; }
          const dataDir = act.dataDir ?? m.dataDir;
          if (dataDir === undefined) { yield { type: 'error', message: 'This host names no data directory, so pass dataDir for the target.', failure: 'invalid' }; return; }
          const files = act.files ?? true;
          const dryRun = act.dryRun === true;
          if (act.switch === true) {
            if (dryRun) { yield { type: 'error', message: 'A dry run cannot switch.', failure: 'invalid' }; return; }
            if (!files) { yield { type: 'error', message: 'A switch needs files moved too, or the machine would come up without its attachments.', failure: 'invalid' }; return; }
            if (m.isSubAgent()) { yield { type: 'error', message: 'A background job cannot switch storage: only its own process would move.', failure: 'denied' }; return; }
          }
          if (act.persist !== undefined && act.switch !== true) { yield { type: 'error', message: 'persist applies to a switch only.', failure: 'invalid' }; return; }
          if (running) { yield { type: 'error', message: 'A move is already running, or a switch is waiting for the machine to go quiet. See status.', failure: 'unavailable' }; return; }
          const source = m.StorageBackend;
          if (source === undefined) { yield { type: 'error', message: 'There is no storage backend in use to copy from.', failure: 'unavailable' }; return; }

          let located: LocatedTarget;
          // `locate` is newer than this plugin's peer range, so it is read structurally.
          const hostLocate = (m.resolver as { locate?: HostLocate } | undefined)?.locate;
          try { located = await locateTarget(act.target, m.projectDir, hostLocate?.bind(m.resolver)); }
          catch (e) { yield { type: 'error', message: e instanceof Error ? e.message : String(e), failure: 'invalid' }; return; }

          // Keyed by the file that would run, so every spelling of one package is one question and one
          // standing answer, and a different package that merely shares a name is a different one.
          const named = located.spec === located.path ? `**${located.path}**` : `**"${located.spec}"** (${located.path})`;
          const decision = await ctx.gate({
            gate:     act.switch === true ? 'switch' : 'move',
            subject:  located.path,
            label:    (dryRun ? `Compare the stored data with the storage plugin ${named}` :
                       act.switch === true ? `Copy all stored data into the storage plugin ${named} and then switch this machine onto it` :
                       `Copy all stored data into the storage plugin ${named}`) +
                      ` (data in ${dataDir})? Its package is loaded to do it, with matbot's full access.`,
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
            target = await openTarget(located, dataDir);
            const opts = { conflicts, dryRun, files, namespaces: act.namespaces, signal: ctx.signal };
            const report = yield* drain(pinned, target, opts);
            const result: MoveResult = { ...report, target: act.target, dataDir, principal: principal.id };
            last = result;

            if (act.switch === true) {
              const reason = complete(report);
              if (reason !== undefined) {
                result.switch = { state: 'refused', reason };
              } else {
                result.switch = { state: 'scheduled' };
                const t = target;
                const persist = act.persist === false ? undefined : { sessionId: ctx.session.id, specifier: act.target, path: located.path };
                // As the caller, so the catch-up sees what the move saw: what a backend shows may depend on
                // the identity in force, and the edge runs under whoever's release reached it.
                const cancel = onContextQuiesce(un => {
                  un();
                  return runAs(principal, () => switchOver(m, pinned, t, result, { ...opts, signal: undefined }, persist));
                });
                pendingSwitch = { cancel, target: t };
                handedOver = true;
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

        default:
          yield { type: 'error', message: `Unknown action "${(act as { action: unknown }).action}". Use move or status.`, failure: 'invalid' };
      }
    },
  },
};

export const plugin: MatbotPluginSpec = {
  apiVersion: PLUGIN_API_VERSION,
  manifest: {
    description: 'Copy the live storage backend\'s documents and files into another storage plugin\'s backend, idempotently, '
      + 'with a conflict policy; optionally switch the machine onto it.',
  },
  tools: [dataMoveTool],
  async setup(services: MatbotMachine): Promise<void> {
    machine = services;
  },
  async teardown(): Promise<void> {
    // A switch not yet made is withdrawn with the plugin. One already made is the registry's: unloading
    // this plugin withdraws its registration and the machine reverts to its boot backend.
    const pending = pendingSwitch;
    pendingSwitch = undefined;
    if (pending !== undefined) {
      pending.cancel();
      if (last?.switch?.state === 'scheduled') last.switch = { state: 'abandoned', reason: 'data-move was unloaded before the machine went quiet' };
      running = false;
      await closeQuietly(pending.target);
    }
    machine = undefined;
  },
};
