import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { release, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { ProjectDiffMode } from '../../packages/contracts/project-diff';
import { Core } from '../../packages/core/core';
import { Store } from '../../packages/core/store';

const trackedFiles = 1000;
const stagedFiles = 100;
const unstagedFiles = 100;
const fixtureChats = 8;
const turnsPerChat = 20;
const sampleIntervalMs = 5;
const executeGit = promisify(execFile);

function milliseconds(value: number): number { return Number(value.toFixed(3)); }

function summarize(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  assert.ok(sorted.length > 0, 'At least one diagnostics query must finish while a diff is running.');
  return {
    samples: sorted.length,
    p95Ms: milliseconds(sorted[Math.ceil(sorted.length * .95) - 1]),
    maxMs: milliseconds(sorted[sorted.length - 1]),
  };
}

async function prepareRepository(root: string) {
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_'))),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  };
  async function git(...args: string[]) {
    const result = await executeGit('git', [
      '-c', 'user.name=Local fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'gc.auto=0', ...args,
    ], { cwd: root, env });
    return result.stdout.trim();
  }
  const gitVersion = await git('--version');
  await git('init', '--quiet');
  const directories = Array.from({ length: 20 }, (_, index) => join(root, 'folder-' + index));
  await Promise.all(directories.map(path => mkdir(path)));
  const file = (index: number) => join(directories[index % directories.length], 'file-' + index + '.txt');

  async function writeRange(first: number, last: number, variant: string) {
    const batchSize = 25;
    for (let start = first; start < last; start += batchSize) {
      const end = Math.min(start + batchSize, last);
      const files: Promise<void>[] = [];
      for (let index = start; index < end; index++) {
        files.push(writeFile(file(index), 'Fixture file ' + index + '\n' + variant + '\n'));
      }
      await Promise.all(files);
    }
  }

  await writeRange(0, trackedFiles, 'initial content');
  await git('add', '--all');
  await git('commit', '--quiet', '-m', 'Initial fixture');
  await writeRange(0, stagedFiles, 'staged test content');
  await git('add', '--all');
  await writeRange(stagedFiles, stagedFiles + unstagedFiles, 'unstaged test content');
  return gitVersion;
}

function seedWorkspace(profileDir: string, root: string): string {
  const store = new Store(join(profileDir, 'state.sqlite'));
  try {
    const project = store.project(root, 'Git diff benchmark');
    for (let index = 0; index < fixtureChats; index++) {
      const conversation = store.newConversation(project.id);
      for (let turnIndex = 0; turnIndex < turnsPerChat; turnIndex++) {
        const { turn } = store.enqueue(conversation.id, 'sample-' + turnIndex, 'Review the fixture.');
        store.state(turn.id, 'running');
        store.append(turn.id, 'Fixture response.');
        store.state(turn.id, 'succeeded');
      }
    }
    return project.id;
  } finally { store.close(); }
}

async function readDiagnostics(core: Core): Promise<void> {
  const snapshot = await core.handle({ type: 'workspace.diagnostics' });
  assert.ok('projectCount' in snapshot);
  assert.equal(snapshot.projectCount, 1);
  assert.equal(snapshot.conversationCount, fixtureChats);
  assert.deepEqual(snapshot.pi, { active: 0, idle: 0, retiring: 0 });
}

async function main(): Promise<void> {
  const temporary = await realpath(tmpdir());
  const fixture = await mkdtemp(join(temporary, 'pipa-git-diff-bench-'));
  let core: Core | undefined;
  try {
    const root = join(fixture, 'project');
    const profileDir = join(fixture, 'profile');
    await Promise.all([mkdir(root), mkdir(profileDir)]);
    const gitVersion = await prepareRepository(root);
    const projectId = seedWorkspace(profileDir, await realpath(root));
    const index = join(root, '.git', 'index');
    const before = await readFile(index);
    core = new Core(profileDir, async () => { throw new Error('Pi is not used in this benchmark'); }, () => {});
    const workspace = core;
    for (let index = 0; index < 4; index++) await readDiagnostics(workspace);

    const started = performance.now();
    let active = 2;
    const diff = (mode: ProjectDiffMode) => {
      const requested = performance.now();
      return workspace.handle({ type: 'project.diff.read', projectId, mode }).then(result => {
        assert.ok('kind' in result && result.kind === 'git_diff' && result.status === 'ok', JSON.stringify(result));
        const expected = mode === 'staged' ? 'staged' : 'unstaged';
        assert.ok(result.text.includes('\n+' + expected + ' test content'));
        const changedFiles = result.text.match(/^diff --git /gm)?.length ?? 0;
        assert.equal(changedFiles, mode === 'staged' ? stagedFiles : unstagedFiles);
        assert.equal(result.truncated, false);
        return { mode, durationMs: milliseconds(performance.now() - requested), changedFiles, patchBytes: Buffer.byteLength(result.text) };
      }).finally(() => { active--; });
    };

    const diffs = Promise.all([diff('staged'), diff('unstaged')]);
    const diagnostics: number[] = [];
    const responseSinceTick: number[] = [];
    const sample = async () => {
      while (active > 0) {
        const scheduled = performance.now() + sampleIntervalMs;
        await delay(sampleIntervalMs);
        if (active === 0) break;
        const dispatched = performance.now();
        await readDiagnostics(workspace);
        const finished = performance.now();
        if (active > 0) {
          diagnostics.push(finished - dispatched);
          responseSinceTick.push(Math.max(0, finished - scheduled));
        }
      }
    };
    const [results] = await Promise.all([diffs, sample()]);
    const elapsedMs = milliseconds(performance.now() - started);
    assert.deepEqual(await readFile(index), before);
    console.log(JSON.stringify({
      runtime: process.version, os: process.platform + ' ' + release(), gitVersion,
      trackedFiles, stagedFiles, unstagedFiles, chats: fixtureChats, persistedTurns: fixtureChats * turnsPerChat,
      elapsedMs, diffs: results, sampleIntervalMs,
      diagnostics: summarize(diagnostics),
      diagnosticsIncludingTimerDelay: summarize(responseSinceTick),
    }, null, 2));
  } finally {
    await core?.close();
    const target = await realpath(fixture);
    assert.equal(dirname(target), temporary);
    await rm(target, { recursive: true, force: true, maxRetries: 3 });
  }
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
