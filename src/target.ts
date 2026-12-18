import { createRequire } from 'node:module';
import { readFile, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { MatbotPluginSpec, StorageBackend } from '@matatbread/matbot-plugin-api';

// The target is named the way `plugins:` names a storage plugin — a package name, or a path to one — and
// is usually NOT loaded: a loaded storage plugin is the backend in use. So it is imported here, from the
// project the host resolves packages from, and opened through its `storageBackend.openAt({ location })`,
// which registers nothing and changes nothing in the module: no setup() runs, so a storage plugin that
// would register itself when hot-loaded does not get the chance. Never through `open`, the boot hook,
// which may mark the module as opened at boot (profiles does) and so change what a later load of it does.
//
// When the package IS loaded, the import is the module instance already in memory, and `openAt` makes a
// second backend over whatever location it is given — which is why the move probes for that case before
// writing (see `assertDistinct`).

/** Where a target spelled one way or another actually is: the entry module, by its real path. */
export interface LocatedTarget { spec: string; url: string; path: string }

/**
 * Find the target WITHOUT running any of it — filesystem lookups only — so that a target that cannot be
 * found is refused before anyone is asked to trust it, and so the question can be put about the file
 * that would actually run: a package name and a path to the same package are two spellings of one
 * answer, and must not be two prompts.
 */
export type HostLocate = (specifier: string) => Promise<string | undefined>;

/**
 * `hostLocate` is the host's `PluginResolver.locate` where it offers one, and its answer is final: it is
 * how the host itself would load the specifier (a source checkout finds its own plugins by name), so a
 * lookup of this plugin's that disagreed would be opening something the host would not. Without one —
 * a host from before it existed — this plugin's own lookup answers instead.
 */
export async function locateTarget(spec: string, projectDir: string | undefined, hostLocate?: HostLocate): Promise<LocatedTarget> {
  let url: string;
  try {
    if (hostLocate !== undefined) {
      const found = await hostLocate(spec);
      if (found === undefined) throw new Error('this installation has no such package (one that would have to be fetched or installed first does not count)');
      url = found;
    } else {
      url = await locate(spec, projectDir);
    }
  } catch (e) {
    throw new Error(`Could not find "${spec}": ${e instanceof Error ? e.message : String(e)}. Install it in the project, or give a path to it.`);
  }
  let path: string;
  try { path = await realpath(fileURLToPath(url)); }
  catch { throw new Error(`Could not find "${spec}": ${url} does not exist. Install it in the project, or give a path to it.`); }
  return { spec, url: pathToFileURL(path).href, path };
}

export async function openTarget(target: LocatedTarget, location: string): Promise<StorageBackend> {
  let mod: { plugin?: MatbotPluginSpec; default?: MatbotPluginSpec };
  try {
    mod = await import(target.url) as typeof mod;
  } catch (e) {
    throw new Error(`Could not import "${target.spec}" (${target.path}): ${e instanceof Error ? e.message : String(e)}`);
  }
  const storage = (mod.plugin ?? mod.default)?.storageBackend;
  if (storage === undefined) throw new Error(`"${target.spec}" is not a storage plugin: it exports no plugin with a storageBackend.`);
  if (storage.openAt === undefined) {
    throw new Error(`"${target.spec}" cannot open a store at a location of its own (it has no storageBackend.openAt), only its one instance, so it cannot be copied to or from.`);
  }
  return storage.openAt({ location });
}

const isPath = (spec: string): boolean => spec.startsWith('.') || isAbsolute(spec);

async function locate(spec: string, projectDir: string | undefined): Promise<string> {
  if (spec.startsWith('file:')) return spec;
  if (isPath(spec)) {
    if (!isAbsolute(spec) && projectDir === undefined) throw new Error(`"${spec}" is relative, and this host names no project directory to resolve it from.`);
    return pathToFileURL(await entryOf(projectDir === undefined ? spec : resolve(projectDir, spec))).href;
  }
  if (projectDir !== undefined) {
    try {
      return pathToFileURL(createRequire(join(projectDir, 'package.json')).resolve(spec)).href;
    } catch { /* an import-only export map, or not installed there — look for the directory */ }
    for (let dir = projectDir; ; dir = dirname(dir)) {
      const pkg = join(dir, 'node_modules', spec);
      if (await isDirectory(pkg)) return pathToFileURL(await entryOf(pkg)).href;
      if (dirname(dir) === dir) break;
    }
  }
  // Resolved from this package's own location: a target installed beside it. Throws if nothing is there.
  return import.meta.resolve(spec);
}

async function isDirectory(path: string): Promise<boolean> {
  try { return (await stat(path)).isDirectory(); } catch { return false; }
}

// A package directory's ESM entry: its export map's `.` (string, or the import/node/default condition),
// then `main`, then index.js.
async function entryOf(path: string): Promise<string> {
  if (!(await isDirectory(path))) return path;
  let pkg: { exports?: unknown; main?: string };
  try { pkg = JSON.parse(await readFile(join(path, 'package.json'), 'utf8')) as typeof pkg; }
  catch { return join(path, 'index.js'); }
  const dot = typeof pkg.exports === 'string' ? pkg.exports : (pkg.exports as Record<string, unknown> | undefined)?.['.'];
  const entry = typeof dot === 'string' ? dot : pick(dot);
  return join(path, entry ?? pkg.main ?? 'index.js');
}

function pick(conditions: unknown): string | undefined {
  if (conditions === null || typeof conditions !== 'object') return undefined;
  const c = conditions as Record<string, unknown>;
  for (const key of ['import', 'node', 'default']) {
    const v = c[key];
    if (typeof v === 'string') return v;
    const nested = pick(v);
    if (nested !== undefined) return nested;
  }
  return undefined;
}
