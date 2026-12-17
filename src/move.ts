import type { FileHandle, FileStore, ImplementationOf, StorageBackend, Store } from '@matatbread/matbot-plugin-api';
import { decide, decideDeletion, syncedAfter, timeOf, type ConflictPolicy, type DeletionOutcome, type Outcome, type Side } from './decide.ts';
import { documentHash, fileHash } from './hash.ts';
import { FILES, identity, LEDGER_NS, Ledgers, nsKind, RETIRED_LEDGER_NS, type Entry } from './ledger.ts';

export { LEDGER_NS } from './ledger.ts';

type Doc = { id: string; version: string };

/**
 * The backend in force at the moment this is called, held. `services.StorageBackend` is a forwarding
 * proxy that binds each method to whichever backend is current when the method is READ, so reading all
 * three in one synchronous expression pins one backend for the whole move — a swap landing meanwhile
 * (another plugin's register, reached at an edge this move does not hold) cannot leave half a namespace
 * read from one backend and half from the next.
 */
export interface Source {
  createStore<T extends Doc>(namespace: string): Store<T>;
  readonly fileStore: ImplementationOf<'MediaStore'>;
  namespaces?: (() => Promise<string[]>) | undefined;
}

export function pin(backend: StorageBackend): Source {
  // `.bind(backend)` binds a raw backend's methods to it, and changes nothing for one read through the
  // proxy: that is already bound to the backend current at the read, and a bound function keeps its
  // `this` however often it is bound again.
  return {
    createStore: backend.createStore.bind(backend),
    fileStore:   backend.fileStore,
    namespaces:  backend.namespaces?.bind(backend),
  };
}

export interface MoveOptions {
  conflicts:   ConflictPolicy;
  /** Decide and report everything; write nothing, probes included. */
  dryRun:      boolean;
  /** Only these namespaces, or — for a source that cannot list its own — the namespaces to move. */
  namespaces?: readonly string[] | undefined;
  files:       boolean;
  /** Delete from the target what was synced once and has since been deleted at the source, as far as
   *  `conflicts` allows. Off, such an item is only counted (`goneFromSource`). */
  deletions?:  boolean | undefined;
  /** Only these item ids, documents and files alike: a selective restore. */
  ids?:        readonly string[] | undefined;
  /**
   * Runs the work on one item (its read, decision and write) where it may safely run, or reports the
   * item `busy` and runs nothing. A restore's sessions go through the session's runner.
   */
  serialise?:  ((namespace: string, id: string, work: () => Promise<void>) => Promise<'ran' | 'busy'>) | undefined;
  /** Why a namespace is not to be visited, or undefined. `named`: the caller listed it in `namespaces`. */
  skip?:       ((namespace: string, named: boolean) => string | undefined) | undefined;
  signal?:     AbortSignal | undefined;
}

/** A count, with the first few ids, so a report of thousands stays readable. */
export interface Sample { count: number; ids: string[]; more?: true }
const SAMPLE = 20;

export interface Tally {
  copied:    number;
  unchanged: number;
  /** The target's copy was kept, by the policy or because it was the newer. */
  kept:      number;
  conflicts: Sample;
  failed:    Sample & { errors: string[] };
  /** Synced once and since gone from the source. Deleted from the target only with `deletions`. */
  goneFromSource: number;
  /** Of those, deleted from the target. */
  deleted:   number;
  /** Left alone because a turn of that session was running: see `MoveOptions.serialise`. */
  busy?:     Sample;
}

export interface NamespaceReport extends Tally { namespace: string }
export type FilesReport = Tally | { skipped: string };

export interface MoveReport {
  conflicts:  ConflictPolicy;
  dryRun:     boolean;
  namespaces: NamespaceReport[];
  files:      FilesReport;
  /** Namespaces not visited, and why. */
  skipped?:   { namespace: string; reason: string }[];
  aborted?:   true;
}

export type MoveEvent =
  | { type: 'progress'; pct: number; message: string }
  | { type: 'done';     report: MoveReport };

export class SameMediumError extends Error {}

function tally(): Tally {
  return {
    copied: 0, unchanged: 0, kept: 0,
    conflicts: { count: 0, ids: [] },
    failed: { count: 0, ids: [], errors: [] },
    goneFromSource: 0,
    deleted: 0,
  };
}

function note(s: Sample, id: string): void {
  s.count++;
  if (s.ids.length < SAMPLE) s.ids.push(id);
  else s.more = true;
}

function count(t: Tally, id: string, o: Outcome): void {
  switch (o.action) {
    case 'skip':     t.unchanged++; break;
    case 'copy':     t.copied++; break;
    case 'keep':     t.kept++; break;
    case 'conflict': note(t.conflicts, id); break;
  }
}

function fail(t: Tally, id: string, e: unknown): void {
  note(t.failed, id);
  if (t.failed.errors.length < SAMPLE) t.failed.errors.push(`${id}: ${e instanceof Error ? e.message : String(e)}`);
}

/**
 * Write a probe into the target and look for it in the source. Two backends over one medium (the
 * target's package is the one in use, opened again on the same directory) would otherwise "move" every
 * document onto itself, report all of it unchanged, and — asked to switch — swap the machine onto a
 * second connection to the same data.
 */
export async function assertDistinct(source: Source, target: Source): Promise<void> {
  const id = `probe-${crypto.randomUUID()}`;
  const there = target.createStore<Doc>(LEDGER_NS);
  await there.set(id, { id, version: crypto.randomUUID() });
  try {
    if (await source.createStore<Doc>(LEDGER_NS).get(id) !== null) {
      throw new SameMediumError('The target is the storage the machine is already using: a document written to it appears in the current backend.');
    }
  } finally {
    await there.delete(id);
  }
}

/**
 * How a target's file store can be made to keep an id: by `put`'s `id` option, which every matbot store
 * honours, or, in a store that predates it, as the name, which the filesystem and SQLite stores used as
 * the id (OPFS and Drive minted their own). Undefined if neither. Asked of the backend rather than looked
 * up by package, so a backend that changes its answer — or one this plugin has never heard of — is
 * judged by what it does. It matters because a
 * session's attachment is a `file-ref` naming the file by id, so a file that arrives under a new id
 * leaves every message that attached it pointing at nothing.
 */
export async function keepsFileIds(files: ImplementationOf<'MediaStore'>): Promise<IdKeeping | undefined> {
  const probe = `.matbot-storage-copy-probe-${crypto.randomUUID()}`;
  if (await probes(files, `${probe}-name`, `${probe}-id`)) return 'id';
  // A store from before `put` took an id ignores it, and keeps the name as the id if it keeps anything.
  if (await probes(files, probe, undefined)) return 'name';
  return undefined;
}

/** How the target is told a file's id: as `put`'s `id` option, or, by a store that predates it, as the name. */
export type IdKeeping = 'id' | 'name';

async function probes(files: ImplementationOf<'MediaStore'>, name: string, id: string | undefined): Promise<boolean> {
  // `id` is newer than the plugin-api this is typed against; a store that predates it ignores it.
  const opts = (id !== undefined ? { id } : {}) as Parameters<FileStore['put']>[3];
  const handle = await files.put(name, 'application/octet-stream', (async function* () { yield new Uint8Array([0]); })(), opts);
  try { return handle.id === (id ?? name); }
  finally { await files.delete(handle.id); }
}

async function* allDocs<T extends Doc>(store: Store<T>): AsyncIterable<T> {
  let cursor: string | undefined;
  do {
    // `immutable`: nothing here edits a document, and the filesystem store answers it from its parse cache.
    const page = await store.query({ immutable: true, ...(cursor !== undefined ? { cursor } : {}) });
    yield* page.items;
    cursor = page.cursor;
  } while (cursor !== undefined);
}

function aborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * Copy every namespace and every file of `source` into `target`, as far as `opts.conflicts` allows.
 * Of the source's data it only reads; the one write there is its identity, once (see `ledger.ts`).
 * Idempotent: an item whose content already matches is never rewritten, so a second run copies exactly
 * what changed since the first.
 */
export async function* move(source: Source, target: Source, opts: MoveOptions): AsyncGenerator<MoveEvent> {
  const report: MoveReport = { conflicts: opts.conflicts, dryRun: opts.dryRun, namespaces: [], files: { skipped: 'not requested' } };
  if (!opts.dryRun) await assertDistinct(source, target);

  // A dry run mints nothing, so with no identities yet it decides from whatever ledger the target has.
  const sourceId = await identity(source, !opts.dryRun);
  const targetId = await identity(target, !opts.dryRun, sourceId);
  const ledgers  = await Ledgers.load(source, target, { source: sourceId, target: targetId });

  let names = opts.namespaces !== undefined ? [...opts.namespaces] : await source.namespaces?.();
  if (names === undefined) {
    throw new Error('The current storage backend cannot list its namespaces, so pass `namespaces` naming the ones to move.');
  }
  // A backend lists only namespaces holding something, so one emptied at the source since the last copy
  // is found through the ledgers instead, or its deletions would never be seen.
  if (opts.namespaces === undefined) names = [...new Set([...names, ...ledgers.namespaces()])].sort();
  names = names.filter(n => n !== LEDGER_NS && n !== RETIRED_LEDGER_NS);
  if (opts.skip !== undefined) {
    const named = new Set(opts.namespaces ?? []);
    names = names.filter(n => {
      const reason = opts.skip!(n, named.has(n));
      if (reason !== undefined) (report.skipped ??= []).push({ namespace: n, reason });
      return reason === undefined;
    });
  }
  const steps = names.length + (opts.files ? 1 : 0);

  for (const [i, ns] of names.entries()) {
    if (aborted(opts.signal)) { report.aborted = true; break; }
    const r: NamespaceReport = { namespace: ns, ...tally() };
    report.namespaces.push(r);
    await moveNamespace(source, target, ledgers, ns, r, opts);
    yield { type: 'progress', pct: Math.round(100 * (i + 1) / Math.max(steps, 1)), message: summary(ns, r) };
  }

  if (opts.files && report.aborted !== true) {
    report.files = await moveFiles(source, target, ledgers, opts);
    if (aborted(opts.signal)) report.aborted = true;
    yield { type: 'progress', pct: 100, message: 'skipped' in report.files ? `files: ${report.files.skipped}` : summary('files', report.files) };
  }
  yield { type: 'done', report };
}

function summary(what: string, t: Tally): string {
  return `${what}: ${t.copied} copied, ${t.unchanged} unchanged, ${t.kept} kept, ${t.deleted} deleted, ${t.conflicts.count} conflicts, ${t.failed.count} failed` +
         (t.busy !== undefined ? `, ${t.busy.count} busy` : '');
}

async function moveNamespace(source: Source, target: Source, ledgers: Ledgers, ns: string, r: Tally, opts: MoveOptions): Promise<void> {
  const from = source.createStore<Doc>(ns);
  const to   = target.createStore<Doc>(ns);
  const entries = ledgers.entries(nsKind(ns));
  const seen    = new Set<string>();
  const now     = Date.now();
  let dirty = false;

  try {
    for await (const doc of opts.ids !== undefined ? byIds(from, opts.ids) : allDocs(from)) {
      if (aborted(opts.signal)) return;
      seen.add(doc.id);
      await serialised(ns, doc.id, r, opts, async () => { try {
        const there  = await to.get(doc.id);
        const synced = entries[doc.id]?.hash;
        const s: Side = { hash: documentHash(doc), time: timeOf(doc) };
        const t: Side | undefined = there === null ? undefined : { hash: documentHash(there), time: timeOf(there) };
        const outcome = decide(s, t, synced, opts.conflicts);
        if (outcome.action === 'copy' && !opts.dryRun) {
          // Verbatim, source version included. Against the version just read, so an edit landing in the
          // target between that read and this write is reported rather than overwritten.
          if (there === null) await to.set(doc.id, doc);
          else if (!(await to.cas(doc.id, there.version, doc)).ok) throw new Error('the target copy changed during the move');
        }
        count(r, doc.id, outcome);
        const next = syncedAfter(outcome, s, synced);
        if (next !== synced && next !== undefined) { entries[doc.id] = { hash: next, at: now }; dirty = true; }
      } catch (e) {
        fail(r, doc.id, e);
      } });
    }
    if (!aborted(opts.signal)) {
      dirty = await settleGone(ns, entries, seen, r, opts, async id => {
        const there = await to.get(id);
        return there === null ? null : {
          hash: documentHash(there),
          // Against the version just read, so an edit landing in between is reported rather than deleted.
          remove: async () => { if (!(await to.delete(id, there.version))) throw new Error('the target copy changed during the move'); },
        };
      }) || dirty;
    }
  } finally {
    // Also on an abort or a throw part-way: what was written is synced, and saying so spares the next run
    // treating each of those as a never-synced pair.
    if (dirty && !opts.dryRun) await ledgers.write(nsKind(ns), entries);
  }
}

/** What a pass needs to know of a target item synced once and gone from the source since. */
type Remaining = { hash: string; remove: () => Promise<void> } | null;

/**
 * Every ledger entry the source no longer has. Counted always; with `deletions`, deleted from the target
 * as `decideDeletion` allows. An entry that names nothing on either side any more is dropped, whatever
 * the option: there is no baseline left to keep. Returns whether the entries changed.
 */
async function settleGone(ns: string, entries: Record<string, Entry>, seen: Set<string>, r: Tally, opts: MoveOptions,
                          remaining: (id: string) => Promise<Remaining>): Promise<boolean> {
  let dirty = false;
  const only = opts.ids !== undefined ? new Set(opts.ids) : undefined;
  for (const [id, e] of Object.entries(entries)) {
    if (seen.has(id) || only?.has(id) === false) continue;
    if (aborted(opts.signal)) break;
    r.goneFromSource++;
    await serialised(ns, id, r, opts, async () => { try {
      const there = await remaining(id);
      if (there === null) { delete entries[id]; dirty = true; return; }
      if (opts.deletions !== true) return;
      const outcome: DeletionOutcome = decideDeletion(there.hash, e.hash, opts.conflicts);
      switch (outcome.action) {
        case 'delete':
          if (!opts.dryRun) await there.remove();
          r.deleted++;
          delete entries[id];
          dirty = true;
          break;
        case 'keep':     r.kept++; break;
        case 'conflict': note(r.conflicts, id); break;
      }
    } catch (err) {
      fail(r, id, err);
    } });
  }
  return dirty;
}

async function serialised(ns: string, id: string, r: Tally, opts: MoveOptions, work: () => Promise<void>): Promise<void> {
  if (opts.serialise === undefined) return work();
  if (await opts.serialise(ns, id, work) === 'busy') note(r.busy ??= { count: 0, ids: [] }, id);
}

async function* byIds<T extends Doc>(store: Store<T>, ids: readonly string[]): AsyncIterable<T> {
  for (const id of ids) {
    const doc = await store.get(id);
    if (doc !== null) yield doc;
  }
}

async function* filesByIds(files: ImplementationOf<'MediaStore'>, ids: readonly string[]): AsyncIterable<FileHandle> {
  for (const id of ids) {
    const file = await files.get(id);
    if (file !== null) yield file;
  }
}

async function moveFiles(source: Source, target: Source, ledgers: Ledgers, opts: MoveOptions): Promise<FilesReport> {
  // A dry run writes no probe; it reports what a store keeping ids would be sent.
  const keeping = opts.dryRun ? 'id' : await keepsFileIds(target.fileStore);
  if (keeping === undefined) {
    return {
      skipped: 'The target\'s file store gives a file an id of its own rather than the one it is handed, so a moved ' +
               'file would lose its id and every session message attaching it would point at nothing. Documents ' +
               'were moved; files were not.',
    };
  }
  const r = tally();
  const entries = ledgers.entries(FILES);
  const seen    = new Set<string>();
  const now     = Date.now();
  let dirty = false;

  try {
    for await (const file of opts.ids !== undefined ? filesByIds(source.fileStore, opts.ids) : source.fileStore.list()) {
      if (aborted(opts.signal)) return r;
      seen.add(file.id);
      try {
        const there  = await target.fileStore.get(file.id);
        const synced = entries[file.id]?.hash;
        const s: Side = { hash: await fileHash(file, opts.signal) };
        const t: Side | undefined = there === null ? undefined : { hash: await fileHash(there, opts.signal) };
        // No time: a file carries only `createdAt`, which a put cannot set, so the ledger alone orders them.
        const outcome = decide(s, t, synced, opts.conflicts);
        if (outcome.action === 'copy' && !opts.dryRun) await copyFile(target.fileStore, file, keeping, opts.signal);
        count(r, file.id, outcome);
        const next = syncedAfter(outcome, s, synced);
        if (next !== synced && next !== undefined) { entries[file.id] = { hash: next, at: now }; dirty = true; }
      } catch (e) {
        fail(r, file.id, e);
      }
    }
    if (!aborted(opts.signal)) {
      dirty = await settleGone(FILES, entries, seen, r, opts, async id => {
        const there = await target.fileStore.get(id);
        // A file has no version to delete against; its hash was read a moment before.
        return there === null ? null : { hash: await fileHash(there, opts.signal), remove: () => target.fileStore.delete(id) };
      }) || dirty;
    }
  } finally {
    if (dirty && !opts.dryRun) await ledgers.write(FILES, entries);
  }
  return r;
}

async function copyFile(to: ImplementationOf<'MediaStore'>, file: FileHandle, keeping: IdKeeping, signal: AbortSignal | undefined): Promise<void> {
  const meta = {
    ...(file.sessionId !== undefined ? { sessionId: file.sessionId } : {}),
    ...(file.messageId !== undefined ? { messageId: file.messageId } : {}),
    ...(file.namespace !== undefined ? { namespace: file.namespace } : {}),
    ...(file.allowed   !== undefined ? { allowed:   file.allowed   } : {}),
    ...(file.originalName !== undefined ? { originalName: file.originalName } : {}),
    ...(keeping === 'id' ? { id: file.id } : {}),
  };
  const written = await to.put(keeping === 'id' ? file.name : file.id, file.mimeType, file.stream(signal), meta);
  if (written.id !== file.id) throw new Error(`the target stored it as "${written.id}"`);
}

/** Whether a report leaves the target holding everything the source does — the condition for a switch. */
export function complete(report: MoveReport): string | undefined {
  if (report.aborted === true) return 'the move was stopped before it finished';
  const parts: Tally[] = [...report.namespaces, ...('skipped' in report.files ? [] : [report.files])];
  const conflicts = parts.reduce((n, t) => n + t.conflicts.count, 0);
  const failed    = parts.reduce((n, t) => n + t.failed.count, 0);
  if (failed > 0)    return `${failed} item(s) could not be copied`;
  if (conflicts > 0) return `${conflicts} conflict(s) were left unresolved`;
  // Including `files: false`: the machine would come up on a backend missing every attachment.
  if ('skipped' in report.files) return 'files were not moved';
  return undefined;
}
