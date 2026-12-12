const { spawn } = require('node:child_process');
const { mkdtemp, realpath, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== '--manual')) {
    throw new Error('Usage: node spikes/browser/run.cjs [--manual]');
  }

  const electron = require('electron');
  const tempRoot = await realpath(tmpdir());
  const profile = await mkdtemp(join(tempRoot, 'pi-pa-browser-'));
  try {
    const child = spawn(electron, [join(__dirname, 'main.cjs'), profile, ...args], {
      shell: false,
      stdio: 'inherit',
    });
    process.exitCode = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code) => resolve(code ?? 1));
    });
  } finally {
    const resolvedProfile = await realpath(profile);
    if (dirname(resolvedProfile) !== tempRoot) {
      throw new Error(`Unexpected location for the browser spike profile: ${resolvedProfile}`);
    }
    await rm(resolvedProfile, { recursive: true, force: true, maxRetries: 3 });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
