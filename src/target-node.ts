import { createRequire } from 'node:module';
import { readFile, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// The Node half of finding a target: a host without `PluginResolver.locate` has this plugin look in the
// project's node_modules or at a path, and an entry module on disk is named by its real path, so that a
// package name and a symlinked path to it are one target. ./target.ts imports this only when it needs it.

/** The file `url` names, by its real path. */
export async function realFile(spec: string, url: string): Promise<{ url: string; path: string }> {
  let path: string;
  try { path = await realpath(fileURLToPath(url)); }
  catch { throw new Error(`Could not find "${spec}": ${url} does not exist. Install it in the project, or give a path to it.`); }
  return { url: pathToFileURL(path).href, path };
}

const isPath = (spec: string): boolean => spec.startsWith('.') || isAbsolute(spec);

export async function locate(spec: string, projectDir: string | undefined): Promise<string> {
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
