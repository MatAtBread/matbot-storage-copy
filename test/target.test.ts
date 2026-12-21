import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { locateTarget, openTarget } from '../src/target.ts';

async function project(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'storage-copy-target-')));   // macOS: /var → /private/var
  const pkg = join(dir, 'node_modules', '@x', 'store');
  await mkdir(join(pkg, 'src'), { recursive: true });
  await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: '@x/store', type: 'module', exports: { '.': { import: './src/index.ts' } } }));
  await writeFile(join(pkg, 'src', 'index.ts'), 'export const plugin = {};');
  return dir;
}

test('a package name and a path to the same package locate one file', async t => {
  const dir = await project();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const byName = await locateTarget('@x/store', dir);
  const byPath = await locateTarget('./node_modules/@x/store', dir);
  assert.equal(byName.path, byPath.path);
  assert.match(byName.path, /src[\\/]index\.ts$/);
});

test('a target that is not there is refused by name, without importing anything', async t => {
  const dir = await project();
  t.after(() => rm(dir, { recursive: true, force: true }));
  await assert.rejects(locateTarget('@x/absent', dir), /Could not find "@x\/absent"/);
  await assert.rejects(locateTarget('./nowhere', dir), /Could not find "\.\/nowhere"/);
});

test('the host\'s answer is final when it has one: found, or refused', async t => {
  const dir = await project();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const elsewhere = join(dir, 'node_modules', '@x', 'store', 'src', 'index.ts');
  const found = await locateTarget('my-alias', dir, async s => s === 'my-alias' ? pathToFileURL(elsewhere).href : undefined);
  assert.equal(found.path, elsewhere);
  // The plugin's own lookup would find @x/store; the host says it is not there, so it is not.
  await assert.rejects(locateTarget('@x/store', dir, async () => undefined), /no such package/);
});

async function storePlugin(dir: string, source: string): Promise<string> {
  const file = join(dir, `plugin-${crypto.randomUUID()}.mjs`);
  await writeFile(file, source);
  return file;
}

test('a target is opened by openAt with the location as given, never by open', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'storage-copy-open-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = await storePlugin(dir, `
    export const calls = [];
    export const plugin = { storageBackend: {
      open:   async d  => { calls.push(['open', d]); return {}; },
      openAt: async at => { calls.push(['openAt', at]); return {}; },
    } };`);
  await openTarget({ spec: file, url: pathToFileURL(file).href, path: file }, 'backup.db');
  const { calls } = await import(pathToFileURL(file).href) as { calls: unknown[] };
  assert.deepEqual(calls, [['openAt', { location: 'backup.db' }]]);
});

test('a storage plugin with no openAt is refused: it has only its one instance', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'storage-copy-open-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = await storePlugin(dir, `export const plugin = { storageBackend: { open: async () => { throw new Error('opened'); } } };`);
  await assert.rejects(openTarget({ spec: 'boot-only', url: pathToFileURL(file).href, path: file }, '/x'),
    /"boot-only" cannot open a store at a location of its own/);
});

test('a target the host locates at a URL that is no file is named by that URL, with nothing of Node asked', async () => {
  const found = await locateTarget('@matatbread/matbot-browser', undefined, async () => 'blob:https://example.test/1234');
  assert.deepEqual(found, { spec: '@matatbread/matbot-browser', url: 'blob:https://example.test/1234', path: 'blob:https://example.test/1234' });
});

test('only the Node lookup imports node: modules statically, so the browser bundle can load the rest', async () => {
  const src = new URL('../src/', import.meta.url);
  const { readdir, readFile } = await import('node:fs/promises');
  for (const f of await readdir(src)) {
    if (!f.endsWith('.ts') || f === 'target-node.ts') continue;
    const text = await readFile(new URL(f, src), 'utf8');
    assert.doesNotMatch(text, /^\s*import\s[^;]*?from\s+['"]node:/m, f);
    assert.doesNotMatch(text, /^\s*import\s+['"]node:/m, f);
  }
});
