import type { FileHandle, ImplementationOf, Store } from '@matatbread/matbot-plugin-api';
import { decide, decideDeletion, type Side } from './decide.ts';
import { canonical, documentHash, fileHash } from './hash.ts';
import { FILES, identity, LEDGER_NS, Ledgers, nsKind, RETIRED_LEDGER_NS } from './ledger.ts';
import type { Source } from './move.ts';

/**
 * A two-way dry run: where the storage in use ("here") and another backend ("there") differ, and which side
 * moved since the two last agreed. It reads both sides and both ledgers and writes nothing, not even an
 * identity, so a pair never copied between has no baseline and everything differing in it is `unsynced`.
 *
 * Each item is classed by the same three hashes `decide` uses (here, there, and the baseline the later of
 * the two ledgers records), so what it reports is what a copy and a restore would do.
 */

type Doc = { id: string; version: string };

/** One item, with each side's `updatedAt` where it carries one. A file carries none. */
export interface Item { id: string; here?: string; there?: string }
export interface Items { count: number; items: Item[]; more?: true }

/** What changed on one side since the two last agreed. */
export interface Moved { new: Items; changed: Items; deleted: Items }

export interface ReconcileTally {
  same:     number;
  /** Changed here since the two last agreed. A copy (latest) carries `new` and `changed` there; `deleted`
   *  only with `deletions`. */
  here:     Moved;
  /** Changed there since. A restore (latest) brings `new` and `changed` here; `deleted` only with `deletions`. */
  there:    Moved;
  /** Changed on both sides (`latest` takes the newer `updatedAt` where both carry one), or deleted on one
   *  and changed on the other (a policy decides). */
  both:     Items;
  /** Different, with no baseline: never synced, or synced before this pair's ledgers. `latest` takes the
   *  newer `updatedAt` where both carry one (`newerHere`, `newerThere`); for the rest a policy decides. */
  unsynced: { newerHere: Items; newerThere: Items; undated: Items };
  /** What each direction would do under `latest`, decided exactly as it would decide it. `delete` needs
   *  `deletions: true`. */
  latest:   { copy: Outcomes; restore: Outcomes };
}

export interface Outcomes { write: number; delete: number; conflict: number }

/**
 * One side of an item asked for by id. `doc` is the document as that side holds it, whole when its JSON is
 * at most `DOC_CAP` bytes; past that, each top-level field over `FIELD_CAP` is left out of `doc` and named
 * in `elided` with its size, so a large session still shows its title and which fields differ. A file's
 * `doc` is its metadata, never its bytes.
 */
export interface Shown { doc: Record<string, unknown>; elided?: Record<string, { bytes: number }> }

/** Both sides of one item asked for by id, and (for a document on both) the top-level fields that differ,
 *  compared as `documentHash` compares them, so `version` is never among them. */
export interface Pair { here: Shown | null; there: Shown | null; differs?: string[] }

export interface NamespaceReconcile extends ReconcileTally { namespace: string; documents?: Record<string, Pair> }
export type FilesReconcile = (ReconcileTally & { documents?: Record<string, Pair> }) | { skipped: string };

export interface ReconcileReport {
  namespaces: NamespaceReconcile[];
  files:      FilesReconcile;
  /** What each direction would do, under `latest`, in a sentence each. */
  toLevel:    string[];
  aborted?:   true;
}

export interface ReconcileOptions {
  namespaces?: readonly string[] | undefined;
  /** Only these item ids, each read by `get` rather than by scanning, and returned on both sides
   *  (`documents`). */
  ids?:        readonly string[] | undefined;
  files:       boolean;
  signal?:     AbortSignal | undefined;
}

const SAMPLE = 20;
/** A document whose JSON is longer than this comes back with its large fields left out. */
export const DOC_CAP = 64 * 1024;
/** In a document over `DOC_CAP`, a top-level field whose JSON is longer than this is left out. */
export const FIELD_CAP = 2 * 1024;

const items = (): Items => ({ count: 0, items: [] });
const moved = (): Moved => ({ new: items(), changed: items(), deleted: items() });
const tally = (): ReconcileTally => ({
  same: 0, here: moved(), there: moved(), both: items(), unsynced: { newerHere: items(), newerThere: items(), undated: items() },
  latest: { copy: { write: 0, delete: 0, conflict: 0 }, restore: { write: 0, delete: 0, conflict: 0 } },
});

const side = (s: Seen): Side => ({ hash: s.hash, time: s.time !== undefined ? Date.parse(s.time) : undefined });

/** One direction, `from` into `into`, as `move` would take it under `latest`. */
function outcome(o: Outcomes, from: Seen | undefined, into: Seen | undefined, synced: string | undefined): void {
  if (from !== undefined) {
    const d = decide(side(from), into === undefined ? undefined : side(into), synced, 'latest');
    if (d.action === 'copy') o.write++;
    else if (d.action === 'conflict') o.conflict++;
  } else if (into !== undefined && synced !== undefined) {
    const d = decideDeletion(into.hash, synced, 'latest');
    if (d.action === 'delete') o.delete++;
    else if (d.action === 'conflict') o.conflict++;
  }
}

function add(s: Items, item: Item): void {
  s.count++;
  if (s.items.length < SAMPLE) s.items.push(item);
  else s.more = true;
}

interface Seen { hash: string; time?: string }

function timeOf(doc: unknown): string | undefined {
  const at = (doc as { updatedAt?: unknown } | null)?.updatedAt;
  return typeof at === 'string' && !Number.isNaN(Date.parse(at)) ? at : undefined;
}

/** Class one id from what each side holds and the baseline. Nothing on either side is nothing to report. */
function classify(t: ReconcileTally, id: string, here: Seen | undefined, there: Seen | undefined, synced: string | undefined): void {
  outcome(t.latest.copy, here, there, synced);
  outcome(t.latest.restore, there, here, synced);
  const item: Item = { id, ...(here?.time !== undefined ? { here: here.time } : {}), ...(there?.time !== undefined ? { there: there.time } : {}) };
  if (here !== undefined && there !== undefined) {
    if (here.hash === there.hash)      t.same++;
    else if (synced === undefined)     add(unsyncedOf(t, here.time, there.time), item);
    else if (there.hash === synced)    add(t.here.changed, item);
    else if (here.hash === synced)     add(t.there.changed, item);
    else                               add(t.both, item);
  } else if (here !== undefined) {
    if (synced === undefined)          add(t.here.new, item);
    else if (here.hash === synced)     add(t.there.deleted, item);
    else                               add(t.both, item);
  } else if (there !== undefined) {
    if (synced === undefined)          add(t.there.new, item);
    else if (there.hash === synced)    add(t.here.deleted, item);
    else                               add(t.both, item);
  }
}

function unsyncedOf(t: ReconcileTally, here: string | undefined, there: string | undefined): Items {
  const a = here !== undefined ? Date.parse(here) : NaN, b = there !== undefined ? Date.parse(there) : NaN;
  if (Number.isNaN(a) || Number.isNaN(b) || a === b) return t.unsynced.undated;
  return a > b ? t.unsynced.newerHere : t.unsynced.newerThere;
}

async function docsOf(store: Store<Doc>, signal: AbortSignal | undefined): Promise<Map<string, Seen>> {
  const out = new Map<string, Seen>();
  let cursor: string | undefined;
  do {
    if (signal?.aborted === true) break;
    const page = await store.query({ immutable: true, ...(cursor !== undefined ? { cursor } : {}) });
    for (const d of page.items) {
      const time = timeOf(d);
      out.set(d.id, { hash: documentHash(d), ...(time !== undefined ? { time } : {}) });
    }
    cursor = page.cursor;
  } while (cursor !== undefined);
  return out;
}

async function docsById(store: Store<Doc>, ids: readonly string[], shown: Map<string, Doc>): Promise<Map<string, Seen>> {
  const out = new Map<string, Seen>();
  for (const id of ids) {
    const d = await store.get(id);
    if (d === null) continue;
    const time = timeOf(d);
    out.set(id, { hash: documentHash(d), ...(time !== undefined ? { time } : {}) });
    shown.set(id, d);
  }
  return out;
}

const byteLength = (text: string): number => new TextEncoder().encode(text).length;

export function show(doc: Record<string, unknown>): Shown {
  if (byteLength(canonical(doc)) <= DOC_CAP) return { doc };
  const kept: Record<string, unknown> = {};
  const elided: Record<string, { bytes: number }> = {};
  for (const [k, v] of Object.entries(doc)) {
    const bytes = byteLength(canonical(v) ?? '');
    if (bytes > FIELD_CAP) elided[k] = { bytes };
    else kept[k] = v;
  }
  return { doc: kept, elided };
}

/** The top-level fields whose canonical JSON differs, `version` excepted, as `documentHash` excepts it. */
export function differs(a: Record<string, unknown>, b: Record<string, unknown>): string[] {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .filter(k => k !== 'version' && canonical(a[k]) !== canonical(b[k]))
    .sort();
}

function pairs(here: Map<string, Doc>, there: Map<string, Doc>): Record<string, Pair> {
  const out: Record<string, Pair> = {};
  for (const id of new Set([...here.keys(), ...there.keys()])) {
    const h = here.get(id) as Record<string, unknown> | undefined, t = there.get(id) as Record<string, unknown> | undefined;
    out[id] = {
      here:  h === undefined ? null : show(h),
      there: t === undefined ? null : show(t),
      ...(h !== undefined && t !== undefined ? { differs: differs(h, t) } : {}),
    };
  }
  return out;
}

type FileMeta = Record<string, unknown>;

function metaOf(f: FileHandle): FileMeta {
  const { stream: _stream, ...meta } = f;
  return meta;
}

async function filesById(files: ImplementationOf<'MediaStore'>, ids: readonly string[], shown: Map<string, FileMeta>, signal: AbortSignal | undefined): Promise<Map<string, Seen>> {
  const out = new Map<string, Seen>();
  for (const id of ids) {
    if (signal?.aborted === true) break;
    const f = await files.get(id);
    if (f === null) continue;
    out.set(id, { hash: await fileHash(f, signal) });
    shown.set(id, metaOf(f));
  }
  return out;
}

async function filesOf(files: ImplementationOf<'MediaStore'>, signal: AbortSignal | undefined): Promise<Map<string, Seen>> {
  const out = new Map<string, Seen>();
  for await (const f of files.list()) {
    if (signal?.aborted === true) break;
    out.set(f.id, { hash: await fileHash(f, signal) });
  }
  return out;
}

function compare(t: ReconcileTally, here: Map<string, Seen>, there: Map<string, Seen>, baseline: Record<string, { hash: string }>,
                 ids: readonly string[] | undefined): void {
  const only = ids !== undefined ? new Set(ids) : undefined;
  for (const id of new Set([...here.keys(), ...there.keys(), ...Object.keys(baseline)])) {
    if (only?.has(id) === false) continue;
    classify(t, id, here.get(id), there.get(id), baseline[id]?.hash);
  }
}

export async function reconcile(here: Source, there: Source, opts: ReconcileOptions): Promise<ReconcileReport> {
  const report: ReconcileReport = { namespaces: [], files: { skipped: 'not requested' }, toLevel: [] };
  const hereId  = await identity(here, false);
  const thereId = await identity(there, false, hereId);
  const ledgers = await Ledgers.load(here, there, { source: hereId, target: thereId });

  let names: string[];
  if (opts.namespaces !== undefined) {
    names = [...opts.namespaces];
  } else {
    const [a, b] = [await here.namespaces?.(), await there.namespaces?.()];
    if (a === undefined || b === undefined) {
      throw new Error(`The ${a === undefined ? 'storage in use' : 'other backend'} cannot list its namespaces, so pass \`namespaces\` naming the ones to compare.`);
    }
    names = [...new Set([...a, ...b, ...ledgers.namespaces()])].sort();
  }
  names = names.filter(n => n !== LEDGER_NS && n !== RETIRED_LEDGER_NS);

  const ids = opts.ids;
  for (const ns of names) {
    if (opts.signal?.aborted === true) { report.aborted = true; break; }
    const t = tally();
    const from = here.createStore<Doc>(ns), into = there.createStore<Doc>(ns);
    if (ids === undefined) {
      compare(t, await docsOf(from, opts.signal), await docsOf(into, opts.signal), ledgers.entries(nsKind(ns)), undefined);
      if (t.same > 0 || differing(t) > 0) report.namespaces.push({ namespace: ns, ...t });
    } else {
      const h = new Map<string, Doc>(), th = new Map<string, Doc>();
      compare(t, await docsById(from, ids, h), await docsById(into, ids, th), ledgers.entries(nsKind(ns)), ids);
      if (t.same > 0 || differing(t) > 0) report.namespaces.push({ namespace: ns, ...t, documents: pairs(h, th) });
    }
  }
  if (opts.files && report.aborted !== true) {
    const t = tally();
    if (ids === undefined) {
      compare(t, await filesOf(here.fileStore, opts.signal), await filesOf(there.fileStore, opts.signal), ledgers.entries(FILES), undefined);
      report.files = t;
    } else {
      const h = new Map<string, FileMeta>(), th = new Map<string, FileMeta>();
      compare(t, await filesById(here.fileStore, ids, h, opts.signal), await filesById(there.fileStore, ids, th, opts.signal), ledgers.entries(FILES), ids);
      report.files = { ...t, documents: filePairs(h, th) };
    }
  }
  if (opts.signal?.aborted === true) report.aborted = true;
  report.toLevel = toLevel(report);
  return report;
}

// A file's metadata is shown, but its difference is in the bytes as often as not, which no field names.
function filePairs(here: Map<string, FileMeta>, there: Map<string, FileMeta>): Record<string, Pair> {
  const out: Record<string, Pair> = {};
  for (const id of new Set([...here.keys(), ...there.keys()])) {
    const h = here.get(id), t = there.get(id);
    out[id] = { here: h === undefined ? null : { doc: h }, there: t === undefined ? null : { doc: t } };
  }
  return out;
}

function differing(t: ReconcileTally): number {
  return t.here.new.count + t.here.changed.count + t.here.deleted.count
       + t.there.new.count + t.there.changed.count + t.there.deleted.count + t.both.count
       + t.unsynced.newerHere.count + t.unsynced.newerThere.count + t.unsynced.undated.count;
}

function toLevel(r: ReconcileReport): string[] {
  const parts: ReconcileTally[] = [...r.namespaces, ...('skipped' in r.files ? [] : [r.files])];
  const sum = (f: (t: ReconcileTally) => number): number => parts.reduce((n, t) => n + f(t), 0);
  if (parts.every(t => differing(t) === 0)) return ['The two hold the same.'];
  const line = (verb: string, where: string, other: string, o: (t: ReconcileTally) => Outcomes): string => {
    const write = sum(t => o(t).write), del = sum(t => o(t).delete), conflict = sum(t => o(t).conflict);
    return `${verb} (conflicts: latest) would write ${write} item(s) ${where}` +
           (del > 0 ? `, and with deletions: true delete the ${del} deleted ${other}` : '') +
           (conflict > 0 ? `; ${conflict} would be left as conflicts, for conflicts: source or dest to decide.` : '.');
  };
  return [
    line('copy', 'there', 'here', t => t.latest.copy),
    line('restore', 'here', 'there', t => t.latest.restore),
  ];
}
