import type {
  CASResult, FileFilter, FileHandle, FileStore, ImplementationOf, MimeType, QueryResult, StorageBackend, Store, StoreQuery,
} from '@matatbread/matbot-plugin-api';

type Doc = { id: string; version: string };

// A Store over a Map, paging two at a time so a caller that ignores `cursor` reads half a namespace.
export class MapStore<T extends Doc> implements Store<T> {
  readonly docs = new Map<string, T>();
  writes = 0;
  async get(id: string): Promise<T | null> { return this.docs.has(id) ? structuredClone(this.docs.get(id)!) : null; }
  async set(id: string, value: T): Promise<void> { this.writes++; this.docs.set(id, structuredClone(value)); }
  async cas(id: string, expected: string, next: T): Promise<CASResult<T>> {
    const cur = this.docs.get(id) ?? null;
    if (cur === null || cur.version !== expected) return { ok: false, current: cur };
    this.writes++;
    this.docs.set(id, structuredClone(next));
    return { ok: true, doc: next };
  }
  async delete(id: string): Promise<boolean> { return this.docs.delete(id); }
  async query(q: StoreQuery): Promise<QueryResult<T>> {
    const all = [...this.docs.values()].sort((a, b) => a.id.localeCompare(b.id));
    const from = q.cursor === undefined ? 0 : Number(q.cursor);
    const items = all.slice(from, from + 2).map(d => structuredClone(d));
    return { items, ...(from + 2 < all.length ? { cursor: String(from + 2) } : {}) };
  }
}

interface Stored { meta: Omit<FileHandle, 'stream'>; bytes: Uint8Array }

export type Keeps = 'id' | 'name' | 'none';

export class MapFileStore implements ImplementationOf<'MediaStore'> {
  readonly files = new Map<string, Stored>();
  writes = 0;
  // 'id': honours put's `id`, as every matbot store now does. 'name': the name is the id and
  // `id` is ignored, as the filesystem and SQLite stores did before. 'none': mints its own whatever it is
  // handed, as OPFS and Drive did.
  private readonly keeps: Keeps;
  constructor(keeps: Keeps = 'id') { this.keeps = keeps; }

  private handle(s: Stored): FileHandle {
    const bytes = s.bytes;
    return { ...s.meta, async *stream() { yield bytes; } };
  }
  async put(name: string | undefined, mimeType: MimeType, data: AsyncIterable<Uint8Array>,
            opts?: { sessionId?: string; messageId?: string; namespace?: string; allowed?: boolean; id?: string }): Promise<FileHandle> {
    const { id: given, ...meta } = opts ?? {};
    this.writes++;
    const chunks: Uint8Array[] = [];
    for await (const c of data) chunks.push(c);
    const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let at = 0;
    for (const c of chunks) { bytes.set(c, at); at += c.length; }
    const id = (this.keeps === 'id' ? given ?? name : this.keeps === 'name' ? name : undefined) ?? crypto.randomUUID();
    const s: Stored = {
      meta: { id, version: crypto.randomUUID(), name: name ?? id, mimeType, size: bytes.length, createdAt: new Date().toISOString(), ...meta },
      bytes,
    };
    this.files.set(id, s);
    return this.handle(s);
  }
  async get(id: string): Promise<FileHandle | null> { const s = this.files.get(id); return s === undefined ? null : this.handle(s); }
  async getByName(name: string): Promise<FileHandle | null> {
    for (const s of this.files.values()) if (s.meta.name === name) return this.handle(s);
    return null;
  }
  async delete(id: string): Promise<void> { this.files.delete(id); }
  async *list(_filter?: FileFilter): AsyncIterable<FileHandle> { for (const s of [...this.files.values()]) yield this.handle(s); }
  putTemp(name: string, mimeType: MimeType, data: AsyncIterable<Uint8Array>): Promise<FileHandle> { return this.put(name, mimeType, data); }
}

export class MapBackend implements StorageBackend {
  readonly stores = new Map<string, MapStore<Doc>>();
  readonly fileStore: MapFileStore;
  closed = false;
  constructor(opts: { keeps?: Keeps } = {}) {
    this.fileStore = new MapFileStore(opts.keeps ?? 'id');
  }
  createStore<T extends Doc>(namespace: string): Store<T> {
    let s = this.stores.get(namespace);
    if (s === undefined) { s = new MapStore<Doc>(); this.stores.set(namespace, s); }
    return s as unknown as Store<T>;
  }
  store(namespace: string): MapStore<Doc> { this.createStore(namespace); return this.stores.get(namespace)!; }
  namespaces?: () => Promise<string[]> = async () =>
    [...this.stores.entries()].filter(([, s]) => s.docs.size > 0).map(([n]) => n).sort();
  async close(): Promise<void> { this.closed = true; }
  writes(): number {
    return [...this.stores.values()].reduce((n, s) => n + s.writes, 0) + this.fileStore.writes;
  }
}

export function bytes(text: string): AsyncIterable<Uint8Array> {
  return (async function* () { yield new TextEncoder().encode(text); })();
}
