// Test-only adaptation of the normal worker CLI entry to the packaged TypeScript source.
// This does not replace Core, any SDK command, or the user's runtime selection.
import { registerHooks } from 'node:module';
const source = new URL('../../../packages/pi-worker/src/main.ts', import.meta.url).href;
const compiled = new URL('../../../packages/pi-worker/src/main.js', import.meta.url).href;
registerHooks({resolve(specifier,context,next) {
  if (specifier===compiled) return {url:source,shortCircuit:true};
  return next(specifier,context);
}});
