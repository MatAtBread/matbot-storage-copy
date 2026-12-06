import { test } from 'node:test';
import assert from 'node:assert/strict';
import { move, pin, type MoveOptions, type MoveReport, type Tally } from '../src/move.ts';
import { reconcile, type NamespaceReconcile, type ReconcileReport } from '../src/reconcile.ts';
import { bytes, MapBackend } from './fakes.ts';

const v = () => crypto.randomUUID();
const at = (min: number) => new Date(Date.UTC(2026, 0, 1, 0, min)).toISOString();

async function run(source: MapBackend, target: MapBackend, o: Partial<MoveOptions> = {}): Promise<MoveReport> {
  for await (const ev of move(pin(source), target, { conflicts: 'latest', dryRun: false, files: true, ...o })) if (ev.type === 'done') return ev.report;
  throw new Error('no report');
}

const put = (b: MapBackend, ns: string, id: string, text: string, min?: number) =>
  b.store(ns).set(id, { id, version: v(), text, ...(min !== undefined ? { updatedAt: at(min) } : {}) } as never);

const ids = (s: { items: { id: string }[] }) => s.items.map(i => i.id).sort();
const nsOf = (r: ReconcileReport, n: string): NamespaceReconcile => r.namespaces.find(x => x.namespace === n)!;
const ofTally = (r: MoveReport, n: string): Tally => r.namespaces.find(x => x.namespace === n)!;

// Synced once, then each side moves on independently: every class reconcile reports, on one namespace.
async function diverged(): Promise<{ here: MapBackend; there: MapBackend }> {
  const here = new MapBackend(), there = new MapBackend();
  for (const id of ['same', 'hereEdit', 'thereEdit', 'bothEdit', 'bothDated', 'hereGone', 'thereGone', 'goneAndEdited'])
    await put(here, 'notes', id, 'v0', 0);
  await run(here, there);
  await put(here, 'notes', 'hereEdit', 'v1', 5);
  await put(there, 'notes', 'thereEdit', 'v1', 5);
  await put(here, 'notes', 'bothEdit', 'h', undefined);
  await put(there, 'notes', 'bothEdit', 't', undefined);
  await put(here, 'notes', 'bothDated', 'h', 7);
  await put(there, 'notes', 'bothDated', 't', 9);
  await here.store('notes').delete('hereGone');
  await there.store('notes').delete('thereGone');
  await here.store('notes').delete('goneAndEdited');
  await put(there, 'notes', 'goneAndEdited', 'v1', 6);
  await put(here, 'notes', 'hereNew', 'v0', 3);
  await put(there, 'notes', 'thereNew', 'v0', 3);
  return { here, there };
}

test('reconcile classes each item by which side moved since the two last agreed', async () => {
  const { here, there } = await diverged();
  const r = await reconcile(pin(here), pin(there), { files: false });
  const n = nsOf(r, 'notes');
  assert.equal(n.same, 1);
  assert.deepEqual(ids(n.here.new), ['hereNew']);
  assert.deepEqual(ids(n.here.changed), ['hereEdit']);
  assert.deepEqual(ids(n.here.deleted), ['hereGone']);
  assert.deepEqual(ids(n.there.new), ['thereNew']);
  assert.deepEqual(ids(n.there.changed), ['thereEdit']);
  assert.deepEqual(ids(n.there.deleted), ['thereGone']);
  assert.deepEqual(ids(n.both), ['bothDated', 'bothEdit', 'goneAndEdited']);
  assert.deepEqual(n.here.changed.items[0], { id: 'hereEdit', here: at(5), there: at(0) }, 'each side\'s updatedAt is shown');
});

test('reconcile\'s latest outcomes are what copy and restore would do, and it writes nothing', async () => {
  const { here, there } = await diverged();
  const before = here.writes() + there.writes();
  const r = await reconcile(pin(here), pin(there), { files: false });
  assert.equal(here.writes() + there.writes(), before, 'not even an identity');

  const copy = ofTally(await run(here, there, { dryRun: true, deletions: true }), 'notes');
  const restore = ofTally(await run(there, here, { dryRun: true, deletions: true }), 'notes');
  const n = nsOf(r, 'notes');
  assert.deepEqual(n.latest.copy, { write: copy.copied, delete: copy.deleted, conflict: copy.conflicts.count });
  assert.deepEqual(n.latest.restore, { write: restore.copied, delete: restore.deleted, conflict: restore.conflicts.count });
  // bothDated is newer there, so restore takes it and copy keeps it; bothEdit has no times, so neither can.
  assert.ok(n.latest.restore.write > 0 && n.latest.copy.conflict > 0);
  assert.equal(r.toLevel.length, 2);
  assert.match(r.toLevel[0]!, /^copy \(conflicts: latest\) would write \d+ item\(s\) there/);
});

test('a pair never synced has no baseline: what differs is unsynced, split by the newer updatedAt', async () => {
  const here = new MapBackend(), there = new MapBackend();
  await put(here, 'notes', 'a', 'h', 5); await put(there, 'notes', 'a', 't', 2);
  await put(here, 'notes', 'b', 'h', 1); await put(there, 'notes', 'b', 't', 4);
  await put(here, 'notes', 'c', 'h');    await put(there, 'notes', 'c', 't');
  await put(here, 'notes', 'd', 'x', 1); await put(there, 'notes', 'd', 'x', 1);
  const n = nsOf(await reconcile(pin(here), pin(there), { files: false }), 'notes');
  assert.deepEqual(ids(n.unsynced.newerHere), ['a']);
  assert.deepEqual(ids(n.unsynced.newerThere), ['b']);
  assert.deepEqual(ids(n.unsynced.undated), ['c']);
  assert.equal(n.same, 1);
});

test('files are compared by content, and two that hold the same say so', async () => {
  const here = new MapBackend(), there = new MapBackend();
  await here.fileStore.put('a.png', 'image/png', bytes('png'), { id: 'a' } as never);
  await put(here, 'notes', 'n', 'x', 1);
  await run(here, there);
  const r = await reconcile(pin(here), pin(there), { files: true });
  assert.deepEqual(r.toLevel, ['The two hold the same.']);
  await there.fileStore.put('a.png', 'image/png', bytes('changed'), { id: 'a' } as never);
  const again = await reconcile(pin(here), pin(there), { files: true });
  assert.ok(!('skipped' in again.files));
  assert.deepEqual(ids((again.files as Exclude<typeof again.files, { skipped: string }>).there.changed), ['a']);
});

test('a side that cannot list its namespaces is refused unless they are named', async () => {
  const here = new MapBackend(), there = new MapBackend();
  delete there.namespaces;
  await assert.rejects(reconcile(pin(here), pin(there), { files: false }), /other backend cannot list its namespaces/);
  await put(here, 'notes', 'n', 'x', 1);
  const r = await reconcile(pin(here), pin(there), { files: false, namespaces: ['notes'] });
  assert.deepEqual(ids(nsOf(r, 'notes').here.new), ['n']);
});

test('reconcile with ids reads only those items and returns both sides, with the fields that differ', async () => {
  const here = new MapBackend(), there = new MapBackend();
  await put(here, 'notes', 'a', 'h', 1); await put(there, 'notes', 'a', 't', 1);
  await put(here, 'notes', 'b', 'x', 1); await put(there, 'notes', 'b', 'x', 1);
  await put(here, 'notes', 'onlyHere', 'h', 1);
  await put(here, 'notes', 'notAsked', 'h'); await put(there, 'notes', 'notAsked', 't');
  const before = here.writes() + there.writes();
  const n = nsOf(await reconcile(pin(here), pin(there), { files: false, ids: ['a', 'b', 'onlyHere', 'nowhere'] }), 'notes');
  assert.equal(here.writes() + there.writes(), before);
  assert.deepEqual(ids(n.unsynced.undated), ['a'], 'equal times, different content');
  assert.deepEqual(ids(n.here.new), ['onlyHere']);
  assert.equal(n.same, 1);
  assert.equal(n.unsynced.undated.items.some(i => i.id === 'notAsked'), false, 'an id not asked for is not compared');
  const docs = n.documents!;
  assert.deepEqual(Object.keys(docs).sort(), ['a', 'b', 'onlyHere']);
  assert.deepEqual(docs.a!.differs, ['text'], 'version differs on every write and is never reported');
  assert.equal((docs.a!.there!.doc as { text: string }).text, 't');
  assert.deepEqual(docs.b!.differs, []);
  assert.equal(docs.onlyHere!.there, null);
  assert.equal(docs.onlyHere!.differs, undefined);
});

test('a large document comes back with its large fields left out, and still says which differ', async () => {
  const here = new MapBackend(), there = new MapBackend();
  const big = (c: string) => c.repeat(70 * 1024);
  await here.store('sessions').set('s', { id: 's', version: v(), title: 'mine', messages: big('a') } as never);
  await there.store('sessions').set('s', { id: 's', version: v(), title: 'mine', messages: big('b') } as never);
  const p = nsOf(await reconcile(pin(here), pin(there), { files: false, ids: ['s'] }), 'sessions').documents!.s!;
  assert.equal(p.here!.doc.title, 'mine');
  assert.equal('messages' in p.here!.doc, false);
  assert.ok(p.here!.elided!.messages!.bytes > 70 * 1024);
  assert.deepEqual(p.differs, ['messages']);
});

test('an item with no baseline stays undated under latest, and is settled for good by copying it with ids', async () => {
  const here = new MapBackend(), there = new MapBackend();
  await put(here, 'jobs', 'j', 'ran at 2'); await put(there, 'jobs', 'j', 'ran at 1');
  await put(here, 'jobs', 'k', 'h');        await put(there, 'jobs', 'k', 't');
  const undated = async () => ids(nsOf(await reconcile(pin(here), pin(there), { files: false }), 'jobs').unsynced.undated);

  const latest = ofTally(await run(here, there, { ids: ['j'] }), 'jobs');
  assert.equal(latest.conflicts.count, 1, 'latest cannot order two undated sides');
  assert.deepEqual(await undated(), ['j', 'k'], 'and records no baseline for them');

  const settled = ofTally(await run(here, there, { ids: ['j'], conflicts: 'source' }), 'jobs');
  assert.equal(settled.copied, 1);
  assert.equal((there.store('jobs').docs.get('k') as never as { text: string }).text, 't', 'an item not named is left alone');
  assert.deepEqual(await undated(), ['k']);

  await put(here, 'jobs', 'j', 'ran at 3');
  const n = nsOf(await reconcile(pin(here), pin(there), { files: false }), 'jobs');
  assert.deepEqual(ids(n.here.changed), ['j'], 'a later change is ordered by the baseline the settling left');
  assert.equal(n.latest.copy.write, 1);
});

test('reconcile with ids shows a file\'s metadata on each side, never its bytes', async () => {
  const here = new MapBackend(), there = new MapBackend();
  await here.fileStore.put('a.png', 'image/png', bytes('png'), { id: 'a' } as never);
  const r = await reconcile(pin(here), pin(there), { files: true, ids: ['a'] });
  const f = r.files as Exclude<typeof r.files, { skipped: string }>;
  assert.deepEqual(ids(f.here.new), ['a']);
  assert.equal(f.documents!.a!.here!.doc.mimeType, 'image/png');
  assert.equal('stream' in f.documents!.a!.here!.doc, false);
  assert.equal(f.documents!.a!.there, null);
});
