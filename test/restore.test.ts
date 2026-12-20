import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { MatbotMachine, PermissionRequest, SessionRunner, ToolContext, ToolEvent } from '@matatbread/matbot-plugin-api';
import { createConstantPrincipalCarrier, installPrincipalCarrier } from '@matatbread/matbot-plugin-api/host';
import { move, pin, type MoveOptions, type MoveReport } from '../src/move.ts';
import { plugin, type ReconcileResult, type RestoreResult } from '../src/index.ts';
import { held } from './fixtures/backup-plugin.ts';
import { bytes, MapBackend } from './fakes.ts';

installPrincipalCarrier(createConstantPrincipalCarrier({ id: 'tester', type: 'user' }));

const v = () => crypto.randomUUID();
const ns = (r: MoveReport, name: string) => r.namespaces.find(n => n.namespace === name)!;
const title = (b: MapBackend, id: string) => (b.store('sessions').docs.get(id) as never as { title: string } | undefined)?.title;

async function run(source: MapBackend, target: MapBackend, o: Partial<MoveOptions> = {}): Promise<MoveReport> {
  for await (const ev of move(pin(source), target, { conflicts: 'latest', dryRun: false, files: true, ...o })) if (ev.type === 'done') return ev.report;
  throw new Error('no report');
}

async function liveWithBackup(): Promise<{ live: MapBackend; backup: MapBackend }> {
  const live = new MapBackend();
  for (const id of ['s1', 's2', 's3']) await live.store('sessions').set(id, { id, version: v(), title: `${id} backed up` } as never);
  await live.fileStore.put('a.png', 'image/png', bytes('png'), { id: 'a' } as never);
  const backup = new MapBackend();
  await run(live, backup);
  for (const id of ['s1', 's2', 's3']) {
    const s = live.store('sessions');
    const d = await s.get(id);
    await s.set(id, { ...d!, version: v(), title: `${id} changed since` } as never);
  }
  return { live, backup };
}

test('ids restores only the items named, documents and files alike', async () => {
  const { live, backup } = await liveWithBackup();
  await live.fileStore.delete('a');
  const r = await run(backup, live, { conflicts: 'source', ids: ['s2', 'a'] });
  assert.equal(title(live, 's2'), 's2 backed up');
  assert.equal(title(live, 's1'), 's1 changed since', 'an item not named is left alone');
  assert.ok(live.fileStore.files.has('a'), 'a named file is restored');
  assert.equal(ns(r, 'sessions').copied, 1);
});

test('ids limits deletions to the items named', async () => {
  const { live, backup } = await liveWithBackup();
  await backup.store('sessions').delete('s1');
  await backup.store('sessions').delete('s3');
  // The backup's copy of each was synced with this backend, so its absence there is a deletion since.
  await run(live, backup, { ids: ['s2'] });
  const r = await run(backup, live, { conflicts: 'source', deletions: true, ids: ['s3'] });
  assert.equal(ns(r, 'sessions').deleted, 1);
  assert.equal(live.store('sessions').docs.has('s3'), false);
  assert.equal(live.store('sessions').docs.has('s1'), true, 'deleted in the backup too, but not named');
});

test('a busy item is reported, not written, and is not recorded as synced', async () => {
  const { live, backup } = await liveWithBackup();
  const r = await run(backup, live, {
    conflicts: 'source',
    serialise: async (n, id, work) => { if (n === 'sessions' && id === 's2') return 'busy'; await work(); return 'ran'; },
  });
  assert.deepEqual(ns(r, 'sessions').busy, { count: 1, ids: ['s2'] });
  assert.equal(title(live, 's2'), 's2 changed since');
  assert.equal(title(live, 's1'), 's1 backed up');
  const again = await run(backup, live, { conflicts: 'source' });
  assert.equal(ns(again, 'sessions').copied, 1, 'restored once no longer busy');
  assert.equal(title(live, 's2'), 's2 backed up');
});

test('a skipped namespace is reported with its reason and not visited', async () => {
  const { live, backup } = await liveWithBackup();
  const r = await run(backup, live, { conflicts: 'source', skip: n => n === 'sessions' ? 'not here' : undefined });
  assert.deepEqual(r.skipped, [{ namespace: 'sessions', reason: 'not here' }]);
  assert.equal(r.namespaces.some(n => n.namespace === 'sessions'), false);
  assert.equal(title(live, 's1'), 's1 changed since');
});

// ── The tool ───────────────────────────────────────────────────────────────────────────────────────

const FIXTURE = new URL('./fixtures/backup-plugin.ts', import.meta.url);

interface Harness {
  machine: MatbotMachine; live: MapBackend; asked: PermissionRequest[]; invalidated: string[];
  busy: Set<string>; writes: string[];
}

function harness(o: { invalidate?: boolean; sessionBusy?: string; current?: unknown } = {}): Harness {
  const live = new MapBackend();
  const invalidated: string[] = [];
  const busy = new Set<string>(o.sessionBusy !== undefined ? [o.sessionBusy] : []);
  const writes: string[] = [];
  const run = {
    write(id: string, attempt: () => Promise<boolean>) {
      writes.push(id);
      if (busy.has(id)) {
        // The runner would run it after the turn; the restore must have cancelled it by then.
        return { deferred: true, done: Promise.resolve().then(() => attempt()).then(() => {}) };
      }
      return { deferred: false, done: attempt().then(() => {}) };
    },
  } as unknown as SessionRunner;
  const machine = {
    StorageBackend: live,
    sessions:       live.createStore('sessions'),
    createStore(n: string) {
      if (n.toLowerCase() === 'settings') throw new Error('a plugin cannot open settings');
      return live.createStore(n);
    },
    run,
    mounted: { observe() {}, ...(o.invalidate !== false ? { invalidate: (k: string) => { invalidated.push(k); } } : {}) },
    dataDir:    '/nowhere',
    projectDir: '/nowhere',
    resolver:   { locate: async () => FIXTURE.href },
    isSubAgent: () => false,
    tools:      { resolve: () => undefined },
    ...(o.current !== undefined ? { registeredBy: (k: string) => k === 'StorageBackend' ? o.current : undefined } : {}),
  } as unknown as MatbotMachine;
  return { machine, live, asked: [], invalidated, busy, writes };
}

async function call(h: Harness, input: object): Promise<{ result?: RestoreResult; error?: string }> {
  await plugin.setup!(h.machine);
  const ctx = {
    gate: async (r: PermissionRequest) => { h.asked.push(r); return { allowed: true, source: 'user' }; },
  } as unknown as ToolContext;
  const out: { result?: RestoreResult; error?: string } = {};
  for await (const ev of plugin.tools![0]!.executor.execute(input, ctx) as AsyncIterable<ToolEvent<unknown>>) {
    if (ev.type === 'result') out.result = ev.value as RestoreResult;
    if (ev.type === 'error') out.error = ev.message;
  }
  return out;
}

async function seedBackup(h: Harness): Promise<void> {
  for (const id of ['s1', 's2']) await h.live.store('sessions').set(id, { id, version: v(), title: `${id} backed up` } as never);
  await h.live.store('settings').set('gate', { id: 'gate', version: v(), data: { 'plugin.add': { '*': true } } } as never);
  await h.live.store('notes').set('n1', { id: 'n1', version: v(), text: 'backed up' } as never);
  held.backend = new MapBackend();
  await run(h.live, held.backend);
  for (const id of ['s1', 's2']) await h.live.store('sessions').set(id, { id, version: v(), title: `${id} changed since` } as never);
  await h.live.store('notes').set('n1', { id: 'n1', version: v(), text: 'changed since' } as never);
  await h.live.store('settings').set('gate', { id: 'gate', version: v(), data: {} } as never);
}

test('restore: the backup wins by default, settings are never written, and the host is told to reload', async () => {
  const h = harness();
  await seedBackup(h);
  const { result, error } = await call(h, { action: 'restore', from: 'backup' });
  assert.equal(error, undefined);
  assert.equal(result?.conflicts, 'source');
  assert.equal(title(h.live, 's1'), 's1 backed up');
  assert.equal((h.live.store('notes').docs.get('n1') as never as { text: string }).text, 'backed up');
  assert.deepEqual((h.live.store('settings').docs.get('gate') as never as { data: unknown }).data, {}, 'a backup\'s gate answers are not restored');
  assert.ok(result?.skipped?.some(s => s.namespace === 'settings'));
  assert.deepEqual(h.writes.sort(), ['s1', 's2'], 'sessions are written through the runner');
  assert.equal(result?.reload, 'reloaded');
  assert.deepEqual(h.invalidated, ['StorageBackend']);
  assert.equal(h.asked[0]?.gate, 'storage_copy.restore');
  assert.equal(held.backend.closed, true, 'the backup is closed');
});

test('restore: a session with a turn running is left alone and reported busy', async () => {
  const h = harness({ sessionBusy: 's2' });
  await seedBackup(h);
  const { result } = await call(h, { action: 'restore', from: 'backup' });
  await new Promise(r => setTimeout(r, 5));
  assert.equal(title(h.live, 's2'), 's2 changed since', 'the deferred write was cancelled, not run after the turn');
  assert.deepEqual(ns(result!, 'sessions').busy?.ids, ['s2']);
  assert.equal(title(h.live, 's1'), 's1 backed up');
});

test('restore: deletions is its own gate, and off by default', async () => {
  const h = harness();
  await seedBackup(h);
  await held.backend.store('notes').delete('n1');
  const plain = await call(h, { action: 'restore', from: 'backup' });
  assert.equal(h.live.store('notes').docs.has('n1'), true);
  assert.equal(ns(plain.result!, 'notes').goneFromSource, 1);
  const deleting = await call(h, { action: 'restore', from: 'backup', deletions: true });
  assert.equal(h.asked[1]?.gate, 'storage_copy.restore-deleting');
  assert.equal(ns(deleting.result!, 'notes').deleted, 1);
  assert.equal(h.live.store('notes').docs.has('n1'), false);
});

test('restore: a dry run writes nothing and tells nobody to reload', async () => {
  const h = harness();
  await seedBackup(h);
  const { result } = await call(h, { action: 'restore', from: 'backup', dryRun: true });
  assert.equal(title(h.live, 's1'), 's1 changed since');
  assert.equal(result?.reload, 'nothing written');
  assert.deepEqual(h.invalidated, []);
});

test('restore: a host that cannot be told says what needs a restart', async () => {
  const h = harness({ invalidate: false });
  await seedBackup(h);
  const { result } = await call(h, { action: 'restore', from: 'backup' });
  assert.match(result!.reload, /until a restart/);
});

// ── Which storage is in use, and reconcile ──────────────────────────────────────────────────────────

test('status, and every result, name the storage plugin in use', async () => {
  const current = { plugin: '@x/storage-in-use', specifier: '@x/storage-in-use' };
  const h = harness({ current: 'host' });
  const status = await call(h, { action: 'status' }) as { result?: { current?: unknown } };
  assert.equal(status.result?.current, 'host');
  const old = harness();
  assert.equal(((await call(old, { action: 'status' })) as { result?: { current?: unknown } }).result?.current, undefined,
    'a host that cannot say is not guessed at');
  // The fixture resolver locates every name to one place, so name the in-use one over another directory.
  const other = harness({ current });
  await seedBackup(other);
  const { result } = await call(other, { action: 'restore', from: 'backup', location: '/elsewhere', dryRun: true });
  assert.deepEqual(result?.current, current);
});

test('copy, restore and reconcile refuse the storage in use by name', async () => {
  const h = harness({ current: { plugin: 'in-use', specifier: 'in-use' } });
  for (const input of [
    { action: 'copy', target: 'backup' }, { action: 'restore', from: 'backup' }, { action: 'reconcile', with: 'backup' },
  ]) {
    const { error } = await call(h, input);
    assert.match(error ?? '', /is the storage in use \(in-use/, input.action);
  }
  assert.deepEqual(h.asked, [], 'refused before anyone is asked');
});

test('reconcile is gated, writes nothing to either side, and closes the other backend', async () => {
  const h = harness();
  await seedBackup(h);
  const before = h.live.writes() + held.backend.writes();
  const out = await call(h, { action: 'reconcile', with: 'backup' }) as unknown as { result?: import('../src/index.ts').ReconcileResult; error?: string };
  assert.equal(out.error, undefined);
  assert.equal(h.asked[0]?.gate, 'storage_copy.reconcile');
  assert.equal(h.live.writes() + held.backend.writes(), before);
  const sessions = out.result!.namespaces.find(n => n.namespace === 'sessions')!;
  assert.equal(sessions.here.changed.count, 2, 'both sessions changed here since the backup');
  assert.ok(out.result!.namespaces.some(n => n.namespace === 'settings'), 'a comparison may read settings; only restore will not write them');
  assert.deepEqual(h.writes, [], 'nothing goes through the runner');
  assert.deepEqual(h.invalidated, []);
  assert.equal(held.backend.closed, true);
});

test('copy and reconcile take ids through the tool; a switch refuses them', async () => {
  const h = harness();
  await seedBackup(h);
  const copied = await call(h, { action: 'copy', target: 'backup', ids: ['n1'], conflicts: 'source', files: false });
  assert.equal(copied.error, undefined);
  assert.equal((held.backend!.store('notes').docs.get('n1') as never as { text: string }).text, 'changed since');
  assert.equal((held.backend!.store('sessions').docs.get('s1') as never as { title: string }).title, 's1 backed up', 'an item not named is left alone');
  assert.match(String(h.asked.at(-1)?.label), /^Copy 1 named item\(s\) into/);

  const compared = await call(h, { action: 'reconcile', with: 'backup', ids: ['s1'], files: false });
  const s = (compared.result as unknown as ReconcileResult).namespaces.find(n => n.namespace === 'sessions')!;
  assert.deepEqual(s.documents!.s1!.differs, ['title']);
  assert.equal(h.asked.at(-1)?.gate, 'storage_copy.reconcile');
  assert.match(String(h.asked.at(-1)?.label), /show both sides' copies/);

  const switched = await call(h, { action: 'copy', target: 'backup', ids: ['n1'], switch: true });
  assert.match(String(switched.error), /takes no ids/);

  // The added plugin opens its own store, not the one copied into, so a switch is to the data directory only.
  const elsewhere = await call(h, { action: 'copy', target: 'backup', location: '/elsewhere', switch: true });
  assert.match(String(elsewhere.error), /takes no location/);
});
