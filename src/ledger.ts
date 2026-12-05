import type { StorageBackend, Store } from '@matatbread/matbot-plugin-api';

/**
 * The bookkeeping a copy keeps in each backend, in a namespace of its own that is never copied:
 *
 * - `self`: the backend's identity, a random id minted the first time a copy writes into it or reads from
 *   it. It is the one thing a copy writes into the backend it reads from, and it is not data.
 * - `<kind>@<peer>`: for one source namespace (`ns:<name>`) or the files (`files`), the hash each item was
 *   last synced at with the backend whose identity is `peer`, and when.
 *
 * Every entry records a moment at which both backends held that content, so the ledgers of a pair are
 * baselines for each other: a copy from S into T reads T's ledger for S and S's ledger for T, and takes
 * the later of the two for each item. That is what lets the first copy BACK to where data came from
 * decide which side changed, rather than finding a conflict in everything that has no `updatedAt`.
 * Keyed by peer because a baseline is only one where both sides once held it: a ledger kept for some
 * other backend says nothing about this pair.
 */
export const LEDGER_NS = 'matbot-storage-copy';
/** The ledger's namespace before this plugin was renamed from data-move: bookkeeping, so not copied either. */
export const RETIRED_LEDGER_NS = 'matbot-data-move';
export const FILES = 'files';
export const nsKind = (ns: string): string => `ns:${ns}`;

const SELF = 'self';

export interface Entry { hash: string; at: number }

type Doc = { id: string; version: string };
interface SelfDoc extends Doc { backend: string }
// An entry written before ledgers had peers is a bare hash, and such a document has no `peer`.
interface LedgerDoc extends Doc { peer?: string; entries: Record<string, Entry | string> }

/**
 * A backend's identity; minted only when `mint`, and never one equal to `not`: a backend cloned outside
 * this plugin (a copied directory) carries its original's, and two backends with one identity would read
 * each other's ledgers as their own.
 */
export async function identity(backend: Pick<StorageBackend, 'createStore'>, mint: boolean, not?: string): Promise<string | undefined> {
  const store = backend.createStore<SelfDoc>(LEDGER_NS);
  const doc = await store.get(SELF);
  if (doc !== null && doc.backend !== not) return doc.backend;
  if (!mint) return undefined;
  const id = crypto.randomUUID();
  await store.set(SELF, { id: SELF, version: crypto.randomUUID(), backend: id });
  return id;
}

async function* allDocs(store: Store<LedgerDoc>): AsyncIterable<LedgerDoc> {
  let cursor: string | undefined;
  do {
    const page = await store.query({ immutable: true, ...(cursor !== undefined ? { cursor } : {}) });
    yield* page.items;
    cursor = page.cursor;
  } while (cursor !== undefined);
}

const isLedger = (d: LedgerDoc): boolean => typeof d.entries === 'object' && d.entries !== null;

function entriesOf(doc: LedgerDoc | undefined): Record<string, Entry> {
  const out: Record<string, Entry> = {};
  for (const [id, e] of Object.entries(doc?.entries ?? {})) out[id] = typeof e === 'string' ? { hash: e, at: 0 } : e;
  return out;
}

/** The ledgers of one copy, from `source` (identity `ids.source`) into `target` (identity `ids.target`). */
export class Ledgers {
  private readonly store: Store<LedgerDoc>;
  private readonly mine:   Map<string, LedgerDoc>;
  private readonly theirs: Map<string, LedgerDoc>;
  private readonly legacy: Map<string, LedgerDoc>;
  private readonly peer:   string | undefined;

  private constructor(store: Store<LedgerDoc>, mine: Map<string, LedgerDoc>, theirs: Map<string, LedgerDoc>,
                      legacy: Map<string, LedgerDoc>, peer: string | undefined) {
    this.store = store; this.mine = mine; this.theirs = theirs; this.legacy = legacy; this.peer = peer;
  }

  static async load(source: Pick<StorageBackend, 'createStore'>, target: Pick<StorageBackend, 'createStore'>,
                    ids: { source?: string | undefined; target?: string | undefined }): Promise<Ledgers> {
    const store  = target.createStore<LedgerDoc>(LEDGER_NS);
    const mine   = new Map<string, LedgerDoc>();
    const legacy = new Map<string, LedgerDoc>();
    const theirs = new Map<string, LedgerDoc>();
    for await (const d of allDocs(store)) {
      if (!isLedger(d)) continue;
      if (d.peer === undefined) legacy.set(d.id, d);
      else if (d.peer === ids.source) mine.set(kindOf(d), d);
    }
    if (ids.target !== undefined) {
      for await (const d of allDocs(source.createStore<LedgerDoc>(LEDGER_NS))) {
        if (isLedger(d) && d.peer === ids.target) theirs.set(kindOf(d), d);
      }
    }
    return new Ledgers(store, mine, theirs, legacy, ids.source);
  }

  /** The namespaces either side has synced with the other, so one emptied at the source is still visited. */
  namespaces(): string[] {
    const kinds = new Set([...this.mine.keys(), ...this.theirs.keys(), ...this.legacy.keys()]);
    return [...kinds].filter(k => k.startsWith('ns:')).map(k => k.slice(3));
  }

  /**
   * The baseline for one kind: this target's ledger for the source and the source's for this target, the
   * later entry winning per item. A ledger from before peers is taken as this target's own, as it was
   * then, until the first write replaces it.
   */
  entries(kind: string): Record<string, Entry> {
    const out = entriesOf(this.mine.get(kind) ?? this.legacy.get(kind));
    for (const [id, e] of Object.entries(entriesOf(this.theirs.get(kind)))) {
      const have = out[id];
      if (have === undefined || e.at > have.at) out[id] = e;
    }
    return out;
  }

  async write(kind: string, entries: Record<string, Entry>): Promise<void> {
    if (this.peer === undefined) throw new Error('a ledger is written only for a source with an identity');
    const id = `${kind}@${this.peer}`;
    await this.store.set(id, { id, version: crypto.randomUUID(), peer: this.peer, entries });
    if (!this.mine.has(kind) && this.legacy.has(kind)) {
      await this.store.delete(kind);
      this.legacy.delete(kind);
    }
  }
}

function kindOf(d: LedgerDoc): string {
  const at = d.id.lastIndexOf('@');
  return at < 0 ? d.id : d.id.slice(0, at);
}
