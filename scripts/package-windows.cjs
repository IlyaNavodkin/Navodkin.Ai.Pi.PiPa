const assert = require('node:assert/strict');
const { cp, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, writeFile } = require('node:fs/promises');
const { basename, dirname, isAbsolute, join, relative, resolve, sep } = require('node:path');

const repo = resolve(__dirname, '..');
const electronRoot = join(repo, 'node_modules', 'electron');
const runtime = join(electronRoot, 'dist');
const excluded = new Set([
  'node_modules', '.git', '.npm-cache', '.electron-cache', '.npmrc', '.pi',
  'auth.json', 'state.sqlite', 'state.sqlite-wal', 'state.sqlite-shm',
  'diagnostics.sqlite', 'diagnostics.sqlite-journal', 'diagnostics.sqlite-wal', 'diagnostics.sqlite-shm',
]);
const profileDatabaseFiles = new Set(['cookies', 'cookies-journal']);
const windowsMachines = new Map([[0x8664, 'x64'], [0xaa64, 'arm64']]);
const compiledPaths = ['apps/desktop', 'packages/contracts', 'packages/core', 'packages/pi-adapter', 'packages/pi-worker'];

async function json(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

async function architecture(executable, label) {
  const file = await open(executable, 'r');
  try {
    const dos = Buffer.alloc(64);
    const pe = Buffer.alloc(6);
    assert.equal((await file.read(dos, 0, dos.length, 0)).bytesRead, dos.length);
    assert.equal(dos.toString('ascii', 0, 2), 'MZ', `${label} is not a Windows binary.`);
    assert.equal((await file.read(pe, 0, pe.length, dos.readUInt32LE(60))).bytesRead, pe.length);
    assert.equal(pe.toString('ascii', 0, 4), 'PE\0\0', `${label} is missing a PE header.`);
    const arch = windowsMachines.get(pe.readUInt16LE(4));
    assert.equal(arch, process.arch, `${label} must match the architecture of this Windows Node installation.`);
    return arch;
  } finally { await file.close(); }
}

async function copyTree(source, destination, omit = () => false) {
  await cp(source, destination, {
    recursive: true,
    force: false,
    errorOnExist: true,
    filter: async (path) => {
      const name = basename(path).toLowerCase();
      if (path !== source) {
        if (excluded.has(name) || name === '.env' || name.startsWith('.env.') || omit(path)) return false;
      }
      const entry = await lstat(path);
      assert.ok(entry.isDirectory() || entry.isFile(), `Unsupported file type in distribution: ${relative(repo, path)}`);
      return !entry.isFile() || !profileDatabaseFiles.has(name);
    },
  });
}

async function installedProduction(lock) {
  assert.equal(lock.lockfileVersion, 3, 'Expected the npm v3 lockfile.');
  const packages = [];
  for (const [path, record] of Object.entries(lock.packages)) {
    if (!path || record.dev) continue;
    assert.ok(/^node_modules\/(?:[^/\\]+\/)*[^/\\]+$/.test(path) && !path.split('/').some(part => part === '.' || part === '..'));
    assert.ok(!record.link, `Cannot package a linked dependency: ${path}`);
    const location = join(repo, ...path.split('/'));
    let installed;
    try { installed = await json(join(location, 'package.json')); }
    catch (error) {
      if (record.optional && error.code === 'ENOENT') continue;
      throw new Error(`Production dependency missing: ${path}. Run npm ci before packaging.`, { cause: error });
    }
    assert.equal(installed.version, record.version, `Production dependency differs from the lockfile: ${path}`);
    packages.push({ path, location });
  }
  return packages.sort((a, b) => a.path.split('/').length - b.path.split('/').length);
}

async function sizeOf(directory) {
  let bytes = 0;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    bytes += entry.isDirectory() ? await sizeOf(path) : (await lstat(path)).size;
  }
  return bytes;
}

async function assertAbsent(target) {
  try { await lstat(target); }
  catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  assert.fail('The destination already exists. Choose a new output directory.');
}

async function checkOutputParent(parent) {
  const inputs = [join(repo, 'node_modules'), ...compiledPaths.map(path => join(repo, 'dist', path))];
  for (const input of inputs) {
    const nested = relative(await realpath(input), parent);
    assert.ok(isAbsolute(nested) || nested === '..' || nested.startsWith('..' + sep),
      `Choose an output directory outside the copied input: ${relative(repo, input)}`);
  }
}

async function main() {
  assert.equal(process.platform, 'win32', 'Run this packaging tool on Windows.');
  const [output, ...unexpected] = process.argv.slice(2);
  assert.ok(output && unexpected.length === 0, 'Usage: node scripts/package-windows.cjs <new-output-directory>');
  const requested = resolve(output);
  const parent = await realpath(dirname(requested));
  const target = join(parent, basename(requested));
  await assertAbsent(target);
  await checkOutputParent(parent);
  const pkg = await json(join(repo, 'package.json'));
  const lock = await json(join(repo, 'package-lock.json'));
  const version = (await readFile(join(runtime, 'version'), 'utf8')).trim();
  assert.equal(version, lock.packages['node_modules/electron'].version, 'Installed Electron differs from the lockfile.');
  const binary = join(runtime, 'electron.exe');
  const arch = await architecture(binary, 'Installed Electron');
  for (const [filename, build] of [
    ['workflow-check-runner.exe', 'build:workflow-check'], ['rewind-runner.exe', 'build:rewind'],
  ]) {
    const native = join(repo, 'dist', 'packages', 'core', 'native', filename);
    const entry = await lstat(native).catch(error => {
      if (error.code === 'ENOENT') throw new Error(`${filename} is missing. Run npm run ${build} before packaging.`);
      throw error;
    });
    assert.ok(entry.isFile(), `${filename} must be a regular file.`);
    await architecture(native, filename);
  }
  const production = await installedProduction(lock);
  for (const entry of [
    pkg.main, 'dist/apps/desktop/renderer/index.html', 'dist/apps/desktop/preload/index.js',
    'dist/packages/core/index.js', 'dist/packages/pi-worker/src/main.js',
  ]) {
    assert.ok((await lstat(join(repo, entry))).isFile(), `Missing compiled file: ${entry}. Run npm run build first.`);
  }

  const stageDirectory = await mkdtemp(join(parent, '.pi-pa-package-'));
  const staging = join(stageDirectory, 'bundle');
  try {
    await copyTree(runtime, staging, path => basename(path) === 'default_app.asar');
    await rename(join(staging, 'electron.exe'), join(staging, 'pi-pa.exe'));
    await require('./brand-windows.cjs')(join(staging,'pi-pa.exe'),join(repo,'dist/apps/desktop/renderer/pi-pa.png'),pkg.version);
    const app = join(staging, 'resources', 'app');
    await mkdir(app, { recursive: true });
    await writeFile(join(app, 'package.json'), JSON.stringify({
      name: pkg.name, version: pkg.version, description: pkg.description, private: true, main: pkg.main, license: pkg.license,
    }, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
    for (const path of compiledPaths) {
      const destination = join(app, 'dist', path);
      await mkdir(dirname(destination), { recursive: true });
      await copyTree(join(repo, 'dist', path), destination);
    }
    for (const { path, location } of production) {
      const destination = join(app, ...path.split('/'));
      await mkdir(dirname(destination), { recursive: true });
      await copyTree(location, destination);
    }
    const bytes = await sizeOf(staging);
    await assertAbsent(target);
    await rename(staging, target);
    console.log(`Packaged pi-pa ${pkg.version} for Windows ${arch} with Electron ${version}.`);
    console.log(`${production.length} production packages, ${(bytes / 2 ** 20).toFixed(1)} MiB. Start ${join(target, 'pi-pa.exe')}.`);
  } finally {
    const owned = await realpath(stageDirectory).catch(error => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (owned && dirname(owned) === parent && basename(owned).startsWith('.pi-pa-package-')) {
      await rm(owned, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

// POSIX packaging uses precisely the same compiled allowlist, lock resolution and copy filters.
module.exports={compiledPaths,json,installedProduction,copyTree,assertAbsent,checkOutputParent};
if (require.main===module)main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
