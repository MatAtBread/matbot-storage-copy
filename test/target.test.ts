import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { locateTarget } from '../src/target.ts';

async function project(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'storage-copy-target-'));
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
  assert.match(byName.path, /src\/index\.ts$/);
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
