// Последовательно запускает все сценарии стенда. Каждый — отдельный процесс,
// чтобы падение одного не скрывало результаты остальных.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const scripts = [
  'r04-sdk.mjs',
  'tools-switch.mjs',
  'session-file.mjs',
  'extension.mjs',
  'prompt-parity.mjs',
  'events.mjs',
];

let failed = 0;
for (const script of scripts) {
  console.log(`\n=== ${script}`);
  const code = await new Promise((resolve) => {
    const child = spawn(process.execPath, [join(here, script)], { stdio: 'inherit', windowsHide: true });
    child.on('close', (status) => resolve(status ?? 1));
  });
  if (code !== 0) failed += 1;
}

console.log(failed === 0 ? '\nВсе сценарии стенда прошли.' : `\nПровалено сценариев: ${failed}`);
process.exitCode = failed === 0 ? 0 : 1;