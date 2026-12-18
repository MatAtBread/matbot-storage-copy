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

// This module runs in both runtimes. What only Node can do (a lookup in node_modules, a real path on disk)
// is in ./target-node.ts, imported only when a target needs it, so a browser never loads it.

/** Where a target spelled one way or another actually is: the entry module, by its real path on Node, by
 *  its URL where it is not a file (the browser bundle's import map). */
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
      url = await (await nodeLookup()).locate(spec, projectDir);
    }
  } catch (e) {
    throw new Error(`Could not find "${spec}": ${e instanceof Error ? e.message : String(e)}. Install it in the project, or give a path to it.`);
  }
  if (!url.startsWith('file:')) return { spec, url, path: url };
  return { spec, ...await (await nodeLookup()).realFile(spec, url) };
}

async function nodeLookup(): Promise<typeof import('./target-node.ts')> {
  try { return await import('./target-node.ts'); }
  catch (e) { throw new Error(`this host offers no way to locate a plugin (${e instanceof Error ? e.message : String(e)})`); }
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
