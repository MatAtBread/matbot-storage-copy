import { test } from 'node:test';
import assert from 'node:assert/strict';
import { complete, LEDGER_NS, move, pin, SameMediumError, type MoveOptions, type MoveReport } from '../src/move.ts';
import { bytes, MapBackend } from './fakes.ts';

const opts = (o: Partial<MoveOptions> = {}): MoveOptions => ({ conflicts: 'latest', dryRun: false, files: true, ...o });

async function run(source: MapBackend, target: MapBackend, o: Partial<MoveOptions> = {}): Promise<MoveReport> {
  for await (const ev of move(pin(source), target, opts(o))) if (ev.type === 'done') return ev.report;
  throw new Error('no report');
}

const ns = (r: MoveReport, name: string) => r.namespaces.find(n => n.namespace === name)!;
const v = () => crypto.randomUUID();

async function seeded(): Promise<MapBackend> {
  const src = new MapBackend();
  const sessions = src.store('sessions');
  for (const id of ['s1', 's2', 's3', 's4', 's5']) {
    await sessions.set(id, { id, version: v(), title: id, updatedAt: '2026-12-01T00:00:00Z' } as never);
  }
  await src.store('settings').set('plugin-x', { id: 'plugin-x', version: v(), data: { a: 1 } } as never);
  await src.fileStore.put('attach-1', 'image/png', bytes('png'), { sessionId: 's1' });
  await src.fileStore.put(undefined, 'text/plain', bytes('anon'));
  for (const store of src.stores.values()) store.writes = 0;
  src.fileStore.writes = 0;
  return src;
}

test('copies every namespace and file, past the first page, keeping file ids', async () => {
  const src = await seeded(), dst = new MapBackend();
  const r = await run(src, dst);
  assert.equal(ns(r, 'sessions').copied, 5);
  assert.equal(ns(r, 'settings').copied, 1);
  assert.deepEqual([...dst.store('sessions').docs.keys()].sort(), ['s1', 's2', 's3', 's4', 's5']);
  assert.deepEqual([...dst.fileStore.files.keys()].sort(), [...src.fileStore.files.keys()].sort());
  assert.equal(dst.fileStore.files.get('attach-1')?.meta.sessionId, 's1');
  assert.equal(complete(r), undefined);
});

test('the current backend is only read', async () => {
  const src = await seeded();
  await run(src, new MapBackend());
  assert.equal(src.writes(), 0);
});

// Writes to the target's data, leaving out the ledger and the two probes a run writes and removes again.
const dataWrites = (b: MapBackend): number =>
  [...b.stores.entries()].filter(([n]) => n !== LEDGER_NS).reduce((n, [, s]) => n + s.writes, 0) + b.fileStore.writes;

test('a second run rewrites nothing and finds everything unchanged', async () => {
  const src = await seeded(), dst = new MapBackend();
  await run(src, dst);
  const before = dataWrites(dst);
  const r = await run(src, dst);
  assert.equal(dataWrites(dst), before + 1);   // the file-id probe, deleted again
  assert.equal(dst.fileStore.files.size, 2);
  assert.equal(ns(r, 'sessions').unchanged, 5);
  assert.ok(!('skipped' in r.files) && r.files.unchanged === 2);
});

test('an edit at the source since the last move is copied; one at the target is kept', async () => {
  const src = await seeded(), dst = new MapBackend();
  await run(src, dst);
  await src.store('settings').set('plugin-x', { id: 'plugin-x', version: v(), data: { a: 2 } } as never);
  await dst.store('sessions').set('s2', { id: 's2', version: v(), title: 'edited there', updatedAt: '2026-12-01T00:00:00Z' } as never);
  const r = await run(src, dst);
  assert.equal(ns(r, 'settings').copied, 1);
  assert.deepEqual((dst.store('settings').docs.get('plugin-x') as never as { data: unknown }).data, { a: 2 });
  assert.equal(ns(r, 'sessions').kept, 1);
  assert.equal((dst.store('sessions').docs.get('s2') as never as { title: string }).title, 'edited there');
  // Stable: the kept edit stays kept.
  assert.equal(ns(await run(src, dst), 'sessions').kept, 1);
});

test('both sides edited: the newer updatedAt wins, and with no time it is a conflict left alone', async () => {
  const src = await seeded(), dst = new MapBackend();
  await run(src, dst);
  await src.store('sessions').set('s1', { id: 's1', version: v(), title: 'src', updatedAt: '2026-12-03T00:00:00Z' } as never);
  await dst.store('sessions').set('s1', { id: 's1', version: v(), title: 'dst', updatedAt: '2026-12-02T00:00:00Z' } as never);
  await src.store('settings').set('plugin-x', { id: 'plugin-x', version: v(), data: 'src' } as never);
  await dst.store('settings').set('plugin-x', { id: 'plugin-x', version: v(), data: 'dst' } as never);
  const r = await run(src, dst);
  assert.equal((dst.store('sessions').docs.get('s1') as never as { title: string }).title, 'src');
  assert.deepEqual(ns(r, 'settings').conflicts, { count: 1, ids: ['plugin-x'] });
  assert.equal((dst.store('settings').docs.get('plugin-x') as never as { data: string }).data, 'dst');
  assert.match(complete(r) ?? '', /conflict/);
});

test('conflicts: source overwrites the target, dest keeps it', async () => {
  const src = await seeded(), dst = new MapBackend();
  await dst.store('settings').set('plugin-x', { id: 'plugin-x', version: v(), data: 'dst' } as never);
  await run(src, dst, { conflicts: 'dest' });
  assert.equal((dst.store('settings').docs.get('plugin-x') as never as { data: string }).data, 'dst');
  await run(src, dst, { conflicts: 'source' });
  assert.deepEqual((dst.store('settings').docs.get('plugin-x') as never as { data: unknown }).data, { a: 1 });
});

test('a dry run decides everything and writes nothing', async () => {
  const src = await seeded(), dst = new MapBackend();
  const r = await run(src, dst, { dryRun: true });
  assert.equal(ns(r, 'sessions').copied, 5);
  assert.equal(dst.writes(), 0);
  assert.equal(dst.stores.get(LEDGER_NS)?.docs.size ?? 0, 0);
});

test('the same medium on both sides is refused before anything is written', async () => {
  const src = await seeded();
  await assert.rejects(run(src, src), SameMediumError);
  assert.equal(src.store(LEDGER_NS).docs.size, 0);
});

test('a file store that mints its own ids gets documents only, and says why', async () => {
  const src = await seeded(), dst = new MapBackend({ keeps: 'none' });
  const r = await run(src, dst);
  assert.ok('skipped' in r.files && /own/.test(r.files.skipped));
  assert.equal(dst.fileStore.files.size, 0);
  assert.equal(ns(r, 'sessions').copied, 5);
  assert.match(complete(r) ?? '', /files/);
});

test('a file named apart from its id keeps both, given a store that takes the id', async () => {
  const src = await seeded();
  await src.fileStore.put('photo.png', 'image/png', bytes('x'), { id: 'minted-elsewhere' });
  const dst = new MapBackend();
  await run(src, dst);
  assert.equal(dst.fileStore.files.get('minted-elsewhere')?.meta.name, 'photo.png');
});

test('a store from before put took an id still keeps ids, through the name', async () => {
  const src = await seeded(), dst = new MapBackend({ keeps: 'name' });
  const r = await run(src, dst);
  assert.deepEqual([...dst.fileStore.files.keys()].sort(), [...src.fileStore.files.keys()].sort());
  assert.equal(complete(r), undefined);
});

test('a source that cannot list its namespaces needs them named', async () => {
  const src = await seeded();
  delete src.namespaces;
  await assert.rejects(run(src, new MapBackend()), /namespaces/);
  const r = await run(src, new MapBackend(), { namespaces: ['settings'] });
  assert.deepEqual(r.namespaces.map(n => n.namespace), ['settings']);
});

test('the ledger is never copied on', async () => {
  const a = await seeded(), b = new MapBackend(), c = new MapBackend();
  await run(a, b);
  assert.ok((await b.namespaces!()).includes(LEDGER_NS));
  const r = await run(b, c);
  assert.ok(!r.namespaces.some(n => n.namespace === LEDGER_NS));
});

test('an item deleted at the source is reported, not deleted from the target', async () => {
  const src = await seeded(), dst = new MapBackend();
  await run(src, dst);
  await src.store('sessions').delete('s3');
  const r = await run(src, dst);
  assert.equal(ns(r, 'sessions').goneFromSource, 1);
  assert.ok(dst.store('sessions').docs.has('s3'));
});

test('stopping part-way still records what was synced, so the rerun finishes the job', async () => {
  const src = await seeded(), dst = new MapBackend();
  const ctl = new AbortController();
  const it = move(pin(src), dst, opts({ signal: ctl.signal }));
  const first = await it.next();               // one namespace done
  assert.equal(first.value?.type, 'progress');
  ctl.abort();
  let report: MoveReport | undefined;
  for await (const ev of it) if (ev.type === 'done') report = ev.report;
  assert.equal(report?.aborted, true);
  assert.match(complete(report!) ?? '', /stopped/);
  const r = await run(src, dst);
  assert.equal(complete(r), undefined);
  assert.equal(ns(r, 'sessions').unchanged + ns(r, 'sessions').copied, 5);
});

test('pin holds the backend that was current, whatever is swapped in later', async () => {
  const a = await seeded(), b = new MapBackend();
  let current: MapBackend = a;
  const proxy = new Proxy({} as MapBackend, {
    get(_t, p) { const v = Reflect.get(current, p, current); return typeof v === 'function' ? v.bind(current) : v; },
  });
  const pinned = pin(proxy);
  current = b;
  assert.equal((await pinned.namespaces!()).length, 2);
});
