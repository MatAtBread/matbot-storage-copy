// The published plugin-api ships TypeScript source, which a matbot host loads through its own hooks and node
// alone refuses under node_modules. A test that imports the plugin entry needs the same: strip types there,
// and resolve the `.js` specifiers that source uses to its `.ts` files.
import { readFileSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';

registerHooks({
  resolve(specifier, context, next) {
    try { return next(specifier, context); }
    catch (e) {
      if (e?.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.endsWith('.js') || !context.parentURL?.includes('/node_modules/')) throw e;
      return next(specifier.slice(0, -3) + '.ts', context);
    }
  },
  load(url, context, next) {
    if (!url.startsWith('file:') || !url.includes('/node_modules/') || !url.endsWith('.ts')) return next(url, context);
    return { format: 'module', source: stripTypeScriptTypes(readFileSync(new URL(url), 'utf8')), shortCircuit: true };
  },
});
