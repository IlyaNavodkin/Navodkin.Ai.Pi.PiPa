const assert = require('node:assert/strict');
const { execFile, fork, spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const { readFileSync } = require('node:fs');
const { mkdir, mkdtemp, readFile, realpath, rm } = require('node:fs/promises');
const { basename, dirname, join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');

const exec = promisify(execFile);
const children = new Map();
const captureLimit = 64 * 1024;
const stdoutLimit = 300 * 1024;

function runtimeEnv() {
  const allowed = new Set(['SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'TEMP', 'TMP']);
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => allowed.has(name.toUpperCase())));
}

function track(child) {
  const exited = once(child, 'close');
  children.set(child, exited);
  void exited.then(() => children.delete(child), () => children.delete(child));
  return exited;
}

function start(runner, fixture, cwd, timeout, mode, args = []) {
  const hash = createHash('sha256').update(readFileSync(fixture)).digest('hex');
  const child = spawn(runner, ['run', String(timeout), cwd, fixture, hash, mode, ...args], {
    cwd, env: runtimeEnv(), shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin.on('error', () => {});
  const stdout = [];
  let bytes = 0;
  child.stdout.on('data', chunk => {
    bytes += chunk.length;
    if (bytes <= stdoutLimit) stdout.push(chunk);
    else child.kill();
  });
  child.stderr.resume();
  const exited = track(child).then(([code, signal]) => ({
    code, signal, json: Buffer.concat(stdout).toString('utf8'),
  }));
  void exited.catch(() => {});
  return { child, exited };
}

async function compile(directory, name) {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !['CL', '_CL_'].includes(key.toUpperCase())));
  const source = name === 'runner' ? join(__dirname, '../../packages/core/native/workflow-check-runner.cpp')
    : join(__dirname, 'fixture.cpp');
  try {
    await exec('cl.exe', [
      '/nologo', '/std:c++20', '/W4', '/WX', '/O2', '/MT', '/EHsc', '/utf-8', '/D_WIN32_WINNT=0x0A00',
      source, '/Fe:' + join(directory, name + '.exe'), ...(name === 'runner' ? ['/link', 'bcrypt.lib'] : []),
    ], { cwd: directory, env, windowsHide: true, timeout: 45_000 });
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Run the spike from an x64 Visual Studio Native Tools Command Prompt.');
    throw new Error([error.message, error.stdout, error.stderr].filter(Boolean).join('\n'));
  }
  return join(directory, name + '.exe');
}

async function within(promise, deadline, label) {
  const signal = AbortSignal.timeout(deadline);
  const fail = once(signal, 'abort').then(() => { throw new Error(`${label} timed out.`); });
  return Promise.race([promise, fail]);
}

async function result(run, status, deadline = 5000) {
  const finished = await within(run.exited, deadline, `Job runner ${status}`);
  assert.equal(finished.code, 0, finished.json);
  const data = JSON.parse(finished.json);
  assert.equal(data.outcome, status, finished.json);
  assert.equal(data.treeExited, true);
  return data;
}

async function waitFor(check, label, timeout = 3000) {
  const limit = performance.now() + timeout;
  do {
    const found = await check();
    if (found) return found;
    await delay(15);
  } while (performance.now() < limit);
  assert.fail(label);
}

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

async function readPid(directory, name) {
  try {
    const text = await readFile(join(directory, name + '.pid'), 'ascii');
    return /^\d+\r?\n$/.test(text) ? Number(text) : undefined;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'EBUSY') return undefined;
    throw error;
  }
}

async function proofOfRunningTree(directory) {
  return waitFor(async () => {
    const pids = await Promise.all([readPid(directory, 'parent'), readPid(directory, 'descendant')]);
    if (pids.every(pid => pid > 4 && alive(pid)) && pids[0] !== pids[1]) return pids;
  }, 'Both native fixture processes should be observed alive before termination.');
}

async function proofOfExit(pids) {
  await waitFor(() => pids.every(pid => !alive(pid)), 'A process from this fixture survived termination.');
}

async function argsAndOutput(runner, fixture, root) {
  const args = ['', 'two words', 'проверка 🧪', 'a "quoted" word', 'ends in \\', 'a\\\"b', '& | % ! ^ < >'];
  const echoed = await result(start(runner, fixture, root, 3500, 'echo', args), 'exited');
  assert.equal(echoed.exitCode, 23);
  assert.equal(Buffer.from(echoed.stdoutHex, 'hex').toString('utf8'), args.join('\n') + '\n');
  assert.equal(Buffer.from(echoed.stderrHex, 'hex').toString('utf8'), 'fixture stderr\n');
  assert.equal(echoed.stdoutTruncated || echoed.stderrTruncated, false);
  const flooded = await result(start(runner, fixture, root, 3500, 'flood'), 'exited');
  assert.equal(flooded.exitCode, 0);
  assert.equal(flooded.stdoutTruncated && flooded.stderrTruncated, true);
  assert.deepEqual(Buffer.from(flooded.stdoutHex, 'hex'), Buffer.alloc(captureLimit, 'O'));
  assert.deepEqual(Buffer.from(flooded.stderrHex, 'hex'), Buffer.alloc(captureLimit, 'E'));
  console.log('Exact Unicode argv and exit 23; stdout/stderr drained and capped at 64 KiB each.');
}

async function cancelTree(runner, fixture, directory, reason) {
  await mkdir(directory);
  const started = performance.now();
  const run = start(runner, fixture, directory, reason === 'timed_out' ? 1000 : 10000, 'tree');
  const pids = await proofOfRunningTree(directory);
  const requested = performance.now();
  if (reason === 'cancelled') run.child.stdin.write('C');
  const cancelled = await result(run, reason, 4000);
  assert.equal(cancelled.exitCode, null, 'Forced termination must not become a confirmed executable exit code.');
  assert.ok(cancelled.peakProcesses >= 2);
  await proofOfExit(pids);
  assert.equal(await readPid(directory, 'descendant'), pids[1]);
  const elapsed = Math.round(performance.now() - (reason === 'timed_out' ? started : requested));
  console.log(`${reason}: both fixture processes exited in ${elapsed} ms; the pre-stop write remained.`);
}

async function waitBeyondLeader(runner, fixture, directory) {
  await mkdir(directory);
  const run = start(runner, fixture, directory, 1000, 'tree-exit');
  const descendant = await waitFor(async () => {
    const [leader, leaf] = await Promise.all([readPid(directory, 'parent'), readPid(directory, 'descendant')]);
    if (leader && leaf && !alive(leader) && alive(leaf)) return leaf;
  }, 'The fixture leader should exit while its descendant remains active.');
  const timedOut = await result(run, 'timed_out');
  assert.equal(timedOut.exitCode, null);
  await proofOfExit([descendant]);
  console.log('Leader exit did not complete its check while the descendant was alive.');
}

async function killController(runner, fixture, directory) {
  await mkdir(directory);
  const controller = fork(__filename, ['--controller', runner, fixture], {
    cwd: directory, env: runtimeEnv(), execPath: process.execPath, windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const exited = track(controller);
  const [{ pid }] = await once(controller, 'message', { signal: AbortSignal.timeout(3000) });
  const pids = await proofOfRunningTree(directory);
  assert.equal(alive(pid), true);
  const started = performance.now();
  assert.ok(controller.kill('SIGKILL'), 'Could not stop the dedicated test controller.');
  await within(exited, 2000, 'Controller exit');
  await proofOfExit([pid, ...pids]);
  console.log(`Controller death: runner and both fixture processes exited in ${Math.round(performance.now() - started)} ms.`);
}

async function killRunner(runner, fixture, directory) {
  await mkdir(directory);
  const run = start(runner, fixture, directory, 10000, 'tree');
  const pids = await proofOfRunningTree(directory);
  const started = performance.now();
  assert.ok(run.child.kill('SIGKILL'), 'Could not stop the dedicated Job handle owner.');
  const stopped = await within(run.exited, 2000, 'Job owner exit');
  assert.equal(stopped.json, '', 'A killed runner cannot report a confirmed result.');
  await proofOfExit(pids);
  console.log(`Runner death: kill-on-close ended both fixture processes in ${Math.round(performance.now() - started)} ms.`);
}

async function main() {
  assert.equal(process.platform, 'win32', 'This spike requires Windows.');
  const dist = join(__dirname, '../../dist');
  await mkdir(dist, { recursive: true });
  const base = await realpath(dist);
  const root = await mkdtemp(join(base, 'pi-pa-workflow-check-'));
  try {
    const build = join(root, 'bin with spaces');
    await mkdir(build);
    const runner = await compile(build, 'runner');
    const fixture = await compile(build, 'fixture');
    await argsAndOutput(runner, fixture, root);
    await cancelTree(runner, fixture, join(root, 'timeout'), 'timed_out');
    await cancelTree(runner, fixture, join(root, 'cancel'), 'cancelled');
    await waitBeyondLeader(runner, fixture, join(root, 'leader-exit'));
    await killController(runner, fixture, join(root, 'controller-stop'));
    await killRunner(runner, fixture, join(root, 'runner-stop'));
  } finally {
    const active = [...children];
    for (const [child] of active) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
    await Promise.allSettled(active.map(([, exited]) => within(exited, 2000, 'Fixture cleanup')));
    const owned = await realpath(root);
    if (dirname(owned) === base && basename(owned).startsWith('pi-pa-workflow-check-')) {
      await rm(owned, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

if (process.argv[2] === '--controller') {
  const [, , , runner, fixture] = process.argv;
  const run = start(runner, fixture, process.cwd(), 10000, 'tree');
  process.send({ pid: run.child.pid });
  const finish = () => { if (process.connected) process.disconnect(); };
  void run.exited.then(finish, finish);
} else {
  main().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
