/**
 * Isolated local source runner for the offline Core CLI and tests. Not a desktop build or type checker.
 * Resolve only local TS imports within this source tree; no network, installs,
 * or generated files. For the shipping desktop build use the regular tsc/Vite path.
 */
import { readFileSync, statSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { extname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const root = fileURLToPath(new URL('../../', import.meta.url));
function inside(path) {
  const part = relative(root, path);
  return part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part) &&
    !part.split(sep).includes('node_modules');
}
const javaScriptExt = p => p.endsWith('.js') ? [p.slice(0, -3) + '.ts'] : [];
const regular = p => { try { return statSync(p).isFile(); } catch { return false; } };
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith('file:') && /^(\.\/|\.\.\/)/.test(specifier)) {
      const file = fileURLToPath(new URL(specifier, context.parentURL));
      if (inside(file)) {
        const choices = !extname(file) ? [file + '.ts', join(file, 'index.ts')] : javaScriptExt(file);
        for (const candidate of choices) if (regular(candidate)) {
          return { url: pathToFileURL(candidate).href, shortCircuit: true };
        }
      }
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (!url.startsWith('file:')) return next(url, context);
    const file = fileURLToPath(url);
    if (!file.endsWith('.ts') || !inside(file)) return next(url, context);
    const source = stripTypeScriptTypes(readFileSync(file, 'utf8'), { mode: 'transform' });
    // Match the Node16/CommonJS project's pathname globals for modules which
    // locate their bundled companions. This harness never fabricates SDKs.
    const prologue = 'const __dirname = import.meta.dirname, __filename = import.meta.filename;\n';
    return { format: 'module', source: prologue + source, shortCircuit: true };
  },
});
