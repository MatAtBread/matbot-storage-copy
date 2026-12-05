import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, decideDeletion, syncedAfter, type ConflictPolicy, type Side } from '../src/decide.ts';

const S = (hash: string, time?: number): Side => ({ hash, time });

// [name, source, target, synced, policy, expected action, expected why]
const cases: [string, Side, Side | undefined, string | undefined, ConflictPolicy, string, string][] = [
  ['never synced, absent from target',            S('a'), undefined, undefined, 'latest', 'copy', 'new'],
  ['identical content',                           S('a'), S('a'),    undefined, 'latest', 'skip', 'unchanged'],
  ['identical content, whatever the policy',      S('a'), S('a'),    'x',       'dest',   'skip', 'unchanged'],
  ['source changed since sync',                   S('b'), S('a'),    'a',       'latest', 'copy', 'source-changed'],
  ['target changed since sync',                   S('a'), S('b'),    'a',       'latest', 'keep', 'target-changed'],
  ['both changed, source newer',                  S('b', 20), S('c', 10), 'a',  'latest', 'copy', 'source-newer'],
  ['both changed, target newer',                  S('b', 10), S('c', 20), 'a',  'latest', 'keep', 'target-newer'],
  ['both changed, same time',                     S('b', 10), S('c', 10), 'a',  'latest', 'conflict', 'both-changed'],
  ['both changed, no times',                      S('b'), S('c'),    'a',       'latest', 'conflict', 'both-changed'],
  ['never synced, differ, newer by time',         S('b', 20), S('c', 10), undefined, 'latest', 'copy', 'source-newer'],
  ['never synced, differ, one side has no time',  S('b', 20), S('c'), undefined, 'latest', 'conflict', 'both-changed'],
  ['source policy overwrites',                    S('a'), S('b'),    'b',       'source', 'copy', 'policy'],
  ['dest policy keeps',                           S('b'), S('a'),    'a',       'dest',   'keep', 'policy'],
  ['deleted in target, source unchanged',         S('a'), undefined, 'a',       'latest', 'keep', 'target-deleted'],
  ['deleted in target, source changed',           S('b'), undefined, 'a',       'latest', 'conflict', 'deleted-and-changed'],
  ['deleted in target, source policy restores',   S('a'), undefined, 'a',       'source', 'copy', 'policy'],
  ['deleted in target, dest policy keeps it gone',S('b'), undefined, 'a',       'dest',   'keep', 'policy'],
];

for (const [name, s, t, synced, policy, action, why] of cases) {
  test(name, () => assert.deepEqual(decide(s, t, synced, policy), { action, why }));
}

test('keeping the target leaves the ledger where it was, so the next run keeps it again', () => {
  const s = S('a'), t = S('b');
  const first = decide(s, t, 'a', 'latest');
  const synced = syncedAfter(first, s, 'a');
  assert.equal(synced, 'a');
  assert.deepEqual(decide(s, t, synced, 'latest'), first);
});

test('a copy records the source hash, so the next run finds the pair unchanged', () => {
  const s = S('b');
  const synced = syncedAfter(decide(s, S('a'), 'a', 'latest'), s, 'a');
  assert.equal(synced, 'b');
  assert.deepEqual(decide(s, s, synced, 'latest'), { action: 'skip', why: 'unchanged' });
});

test('deleted at the source, target unchanged since: delete', () =>
  assert.deepEqual(decideDeletion('a', 'a', 'latest'), { action: 'delete', why: 'source-deleted' }));
test('deleted at the source, target changed since: conflict', () =>
  assert.deepEqual(decideDeletion('b', 'a', 'latest'), { action: 'conflict', why: 'changed-and-deleted' }));
test('deleted at the source, source policy deletes', () =>
  assert.deepEqual(decideDeletion('b', 'a', 'source'), { action: 'delete', why: 'policy' }));
test('deleted at the source, dest policy keeps', () =>
  assert.deepEqual(decideDeletion('a', 'a', 'dest'), { action: 'keep', why: 'policy' }));
