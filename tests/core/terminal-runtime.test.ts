import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, realpath, rename, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { isCoreRequest, isDesktopRequest } from '../../packages/contracts';
import { isTerminalCommand, MAX_TERMINAL_INPUT_CHARS, type TerminalEvent } from '../../packages/contracts/terminal';
import { Core } from '../../packages/core/core';
import { MAX_TERMINAL_REPLAY_BYTES, TerminalRuntime } from '../../apps/desktop/main/terminal-runtime';

const first = randomUUID();
const second = randomUUID();

function nativeFixture() {
  const children: { cwd: string; frames: Buffer[]; process: ChildProcessWithoutNullStreams }[] = [];
  const events: TerminalEvent[] = [];
  const runtime = new TerminalRuntime(projectId => Promise.resolve(`C:\\fixture\\${projectId}`), event => events.push(event), cwd => {
    const process = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(),
      stdin: new PassThrough(), kill: () => { queueMicrotask(() => process.emit('close', null, 'SIGTERM')); return true; } });
    const frames: Buffer[] = [];
    process.stdin.on('data', frame => {
      frames.push(frame);
      if (frame[0] === 81) queueMicrotask(() => process.emit('close', 0, null));
    });
    const launched = process as unknown as ChildProcessWithoutNullStreams;
    children.push({ process: launched, cwd, frames });
    return launched;
  });
  const snapshot = (projectId: string) => runtime.handle({ type: 'snapshot', projectId });
  const open = (projectId: string) => runtime.handle({ type: 'start', projectId, cols: 80, rows: 24 });
  return { runtime, children, events, snapshot, open };
}

test('only the private Core route resolves a registered terminal project; input and dimensions are bounded', () => {
  const route = { type: 'terminal.resolveProject', projectId: first };
  assert.equal(isCoreRequest(route), true);
  assert.equal(isDesktopRequest(route), false);
  assert.equal(isTerminalCommand({ type: 'start', projectId: first, cols: 80, rows: 24, cwd: 'C:\\' }), false);
  assert.equal(isTerminalCommand({ type: 'start', projectId: first, cols: 1000, rows: 24 }), false);
  assert.equal(isTerminalCommand({ type: 'write', projectId: first, sessionId: second, data: '\u0003' }), true);
  assert.equal(isTerminalCommand({ type: 'write', projectId: first, sessionId: second, data: 'x'.repeat(MAX_TERMINAL_INPUT_CHARS + 1) }), false);
});

test('Core resolves only a registered project and rejects a replaced checkout path', async () => {
  const temp = await realpath(tmpdir());
  const prefix = 'pi-pa-terminal-project-';
  const root = await mkdtemp(join(temp, prefix));
  const core = new Core(join(root, 'profile'), async () => { throw new Error('Unexpected Pi session'); }, () => {});
  try {
    const cwd = join(root, 'project');
    const other = join(root, 'other');
    await mkdir(cwd);
    await mkdir(other);
    const project = await core.handle({ type: 'project.create', root: cwd });
    assert.ok('root' in project);
    assert.deepEqual({ ...await core.handle({ type: 'terminal.resolveProject', projectId: project.id }) }, project);
    await assert.rejects(core.handle({ type: 'terminal.resolveProject', projectId: randomUUID() }), /Проект не найден/);
    await rename(cwd, join(root, 'original'));
    await symlink(other, cwd, process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(core.handle({ type: 'terminal.resolveProject', projectId: project.id }), /Расположение папки проекта изменилось/);
  } finally {
    await core.close();
    const target = await realpath(root);
    if (dirname(target) === temp && basename(target).startsWith(prefix)) await rm(target, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('deduplicates starts, validates project and session scope, and forwards exact input and dimensions', async t => {
  const { runtime, children, snapshot, open } = nativeFixture();
  t.after(() => runtime.close());
  assert.deepEqual(await snapshot(first), { kind: 'snapshot', state: null, offset: 0, data: new Uint8Array() });
  const pending = open(first);
  const repeated = open(first);
  await setImmediate();
  assert.equal(children.length, 1);
  assert.equal(children[0].cwd, `C:\\fixture\\${first}`);
  children[0].process.stderr.emit('data', Buffer.from('REA'));
  children[0].process.stderr.emit('data', Buffer.from('DY\n'));
  const result = await pending;
  assert.deepEqual(await repeated, result);
  assert.ok(result.kind === 'snapshot' && result.state?.status === 'running');
  const { sessionId } = result.state;
  assert.deepEqual(await runtime.handle({ type: 'write', projectId: second, sessionId, data: 'echo test' }), { kind: 'rejected', reason: 'stale' });
  assert.deepEqual(await runtime.handle({ type: 'write', projectId: first, sessionId, data: 'ё\r\u0003' }), { kind: 'accepted' });
  assert.deepEqual(await runtime.handle({ type: 'resize', projectId: first, sessionId, cols: 100, rows: 40 }), { kind: 'accepted' });
  const [input, size] = children[0].frames;
  assert.equal(input[0], 'I'.charCodeAt(0));
  assert.equal(input.readUInt32LE(1), Buffer.byteLength('ё\r\u0003'));
  assert.equal(input.subarray(5).toString(), 'ё\r\u0003');
  assert.equal(size[0], 'R'.charCodeAt(0));
  assert.equal(size.readUInt16LE(5), 100);
  assert.equal(size.readUInt16LE(7), 40);
  await runtime.handle({ type: 'stop', projectId: first, sessionId });
  await setImmediate();
  const stopped = await snapshot(first);
  assert.ok(stopped.kind === 'snapshot' && stopped.state?.status === 'stopped');
  assert.deepEqual(await runtime.handle({ type: 'stop', projectId: first, sessionId }), { kind: 'state', state: stopped.state });
});

test('retains the bounded output tail with a byte offset, terminal exit status, and a fresh session on explicit restart', async t => {
  const { runtime, children, events, snapshot, open } = nativeFixture();
  t.after(() => runtime.close());
  const opened = open(first);
  await setImmediate();
  const child = children[0].process;
  child.stdout.emit('data', Buffer.from('old'));
  child.stderr.emit('data', Buffer.from('READY\n'));
  const original = await opened;
  assert.ok(original.kind === 'snapshot' && original.state);
  child.stdout.emit('data', Buffer.alloc(MAX_TERMINAL_REPLAY_BYTES + 20, 97));
  child.stdout.emit('data', Buffer.from('end'));
  child.emit('close', 7, null);
  const view = await snapshot(first);
  assert.ok(view.kind === 'snapshot' && view.state);
  assert.deepEqual(view.state, { ...original.state, status: 'exited', exitCode: 7 });
  assert.equal(view.offset, 26);
  assert.equal(view.data.length, MAX_TERMINAL_REPLAY_BYTES);
  assert.equal(Buffer.from(view.data.slice(-3)).toString(), 'end');
  assert.ok(events.some(event => event.kind === 'output' && event.projectId === first));
  const replacement = open(first);
  await setImmediate();
  children[1].process.stderr.emit('data', Buffer.from('READY\n'));
  const fresh = await replacement;
  assert.ok(fresh.kind === 'snapshot' && fresh.state);
  assert.notEqual(fresh.state.sessionId, original.state.sessionId);
  assert.deepEqual(await runtime.handle({ type: 'write', projectId: first, sessionId: original.state.sessionId, data: 'old' }), { kind: 'rejected', reason: 'stale' });
});
