const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const { mkdir, mkdtemp, readdir, readFile, realpath, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const { createInterface } = require('node:readline');
const { createPiFixture } = require('./r04.cjs');

const initialPrompt = 'PIPA_CLONE_INITIAL';
const initialReply = 'PIPA_CLONE_INITIAL_REPLY';
const nextPrompt = 'PIPA_CLONE_NEXT';
const nextReply = 'PIPA_CLONE_NEXT_REPLY';

function startSavedRpc(cwd, env, sessionDir, sessionFile) {
  const entry = join(__dirname, '../../node_modules/@earendil-works/pi-coding-agent/dist/bundle/rpc-entry.js');
  const child = spawn(process.execPath, [
    entry, '--session-dir', sessionDir, '--offline', '--no-tools', '--no-extensions',
    '--no-mcp', '--no-skills', '--no-context-files', '--no-approve',
    ...(sessionFile ? ['--session', sessionFile] : []),
  ], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const exited = once(child, 'close');
  void exited.catch(() => {});
  const events = new EventEmitter();
  const records = [];
  let failure;
  const stopped = () => {
    failure = 'Pi exited before the expected RPC record.';
    events.emit('record');
  };
  child.on('error', stopped);
  child.on('close', stopped);
  child.stdin.on('error', stopped);
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on('line', (line) => {
    try { records.push(JSON.parse(line)); }
    catch { failure = 'Pi emitted invalid RPC JSON.'; }
    events.emit('record');
  });
  async function waitFor(matches, after = 0) {
    const signal = AbortSignal.timeout(20_000);
    for (;;) {
      const record = records.slice(after).find(matches);
      if (record) return record;
      assert.equal(failure, undefined, failure);
      await once(events, 'record', { signal });
    }
  }
  let sequence = 0;
  return {
    records,
    waitFor,
    async send(type, fields = {}) {
      const id = `clone-fixture-${++sequence}`;
      child.stdin.write(JSON.stringify({ type, id, ...fields }) + '\n');
      const response = await waitFor(entry => entry.type === 'response' && entry.id === id);
      assert.equal(response.success, true, `Pi did not accept ${type}.`);
      return response.data;
    },
    async close() {
      child.stdin.end();
      const timer = setTimeout(() => child.kill(), 5000);
      try { await exited; }
      finally { clearTimeout(timer); }
    },
  };
}

async function prompt(rpc, fixture, index, input, output, context) {
  const start = rpc.records.length;
  const accepted = await rpc.send('prompt', { message: input });
  assert.equal(accepted.disposition, 'started');
  const call = await fixture.waitFor(index);
  assert.deepEqual(call.context.filter(message => message.role !== 'system'), context);
  call.reply(output);
  const settled = await rpc.waitFor(entry => entry.type === 'agent_settled', start);
  assert.equal(settled.aborted, false);
  return call.model;
}

async function cloneInto(rpc, original, directory) {
  const originalPath = resolve(original.sessionFile);
  assert.deepEqual(await rpc.send('clone'), { cancelled: false });
  const clone = await rpc.send('get_state');
  const clonePath = resolve(clone.sessionFile);
  assert.equal(await realpath(dirname(clonePath)), await realpath(directory));
  assert.notEqual(clonePath, originalPath);
  assert.notEqual(clone.sessionId, original.sessionId);
  const header = JSON.parse((await readFile(clonePath, 'utf8')).split('\n', 1)[0]);
  assert.equal(header.id, clone.sessionId);
  assert.equal(resolve(header.parentSession), originalPath);
  return clonePath;
}

async function main() {
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, 'pi-pa-clone-'));
  const sessions = join(root, 'sessions');
  let fixture;
  let rpc;
  try {
    await mkdir(sessions);
    fixture = await createPiFixture(root);
    rpc = startSavedRpc(root, fixture.environment, sessions);
    const initialModel = await prompt(rpc, fixture, 1, initialPrompt, initialReply, [{ role: 'user', text: initialPrompt }]);
    const original = await rpc.send('get_state');
    const originalPath = resolve(original.sessionFile);
    assert.equal(await realpath(dirname(originalPath)), await realpath(sessions));
    const originalBytes = await readFile(originalPath);

    const clonePath = await cloneInto(rpc, original, sessions);
    assert.deepEqual(await readFile(originalPath), originalBytes);
    assert.equal(fixture.count, 1, 'Clone should not send a model request.');

    const continuedModel = await prompt(rpc, fixture, 2, nextPrompt, nextReply, [
      { role: 'user', text: initialPrompt },
      { role: 'assistant', text: initialReply },
      { role: 'user', text: nextPrompt },
    ]);
    assert.equal(continuedModel, initialModel);
    await rpc.close();
    rpc = undefined;
    assert.deepEqual(await readFile(originalPath), originalBytes);
    assert.ok((await readFile(clonePath, 'utf8')).includes(nextReply));
    assert.equal(fixture.count, 2);
    console.log(`Pi clone selected ${basename(clonePath)} from ${basename(originalPath)}. The source bytes and model context were preserved.`);

    const destination = join(root, 'destination');
    await mkdir(destination);
    assert.deepEqual(await readdir(destination), []);
    rpc = startSavedRpc(root, fixture.environment, destination, originalPath);
    const reopened = await rpc.send('get_state');
    assert.equal(resolve(reopened.sessionFile), originalPath);
    assert.equal(reopened.sessionId, original.sessionId);
    const directClone = await cloneInto(rpc, reopened, destination);
    await rpc.close();
    rpc = undefined;
    assert.deepEqual(await readdir(destination), [basename(directClone)]);
    assert.deepEqual(await readFile(originalPath), originalBytes);
    assert.equal(fixture.count, 2, 'The direct clone should not send a model request.');
    console.log(`Pi clone created ${basename(directClone)} directly in the separate --session-dir and preserved the original.`);
  } finally {
    try { await rpc?.close(); }
    finally {
      await fixture?.close();
      const target = await realpath(root);
      if (dirname(target) === base && basename(target).startsWith('pi-pa-clone-')) {
        await rm(target, { force: true, recursive: true, maxRetries: 3 });
      }
    }
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
