import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { isDesktopRequest, type Project } from '../../packages/contracts';
import type { ProjectRevertResult } from '../../packages/contracts/project-revert';
import { Core } from '../../packages/core/core';

const executeGit = promisify(execFile);
const segments = ['src', 'текст [1].txt'];
const current = 'Рабочая версия А\n';
const external = 'Рабочая версия Б\n';
const indexed = 'Версия в индексе\n';

async function fixture(t: TestContext) {
  const temporary = await fs.realpath(tmpdir());
  const base = await fs.mkdtemp(join(temporary, 'pipa-revert-test-'));
  const root = join(base, 'project');
  const profile = join(base, 'profile');
  const target = join(root, ...segments);
  const index = join(root, '.git', 'index');
  const instances: Core[] = [];
  t.after(async () => {
    for (const core of instances.reverse()) await core.close();
    const resolved = await fs.realpath(base);
    assert.equal(dirname(resolved), temporary);
    await fs.rm(resolved, { recursive: true, force: true, maxRetries: 3 });
  });
  await fs.mkdir(dirname(target), { recursive: true });
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_'))),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  };
  const git = (...args: string[]) => executeGit('git', [
    '--literal-pathspecs', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args,
  ], { cwd: root, env });
  try { await git('--version'); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') { t.skip('Git is not installed'); return; }
    throw error;
  }
  await git('init', '--quiet');
  await fs.writeFile(target, 'Первый коммит\n');
  await git('add', '--all');
  await git('commit', '--quiet', '-m', 'Initial fixture');
  await fs.writeFile(target, indexed);
  await git('add', '--all');
  await fs.writeFile(target, current);
  const boot = () => {
    const core = new Core(profile, async () => { throw new Error('Pi is not used for file restore'); }, () => {});
    instances.push(core);
    return core;
  };
  const core = boot();
  const project = await core.handle({ type: 'project.create', root }) as Project;
  const preview = async () => {
    const outcome = await core.handle({ type: 'project.revert.preview', projectId: project.id, segments });
    assert.ok('kind' in outcome && outcome.kind === 'file_revert_preview' && outcome.status === 'ready', JSON.stringify(outcome));
    return outcome;
  };
  const command = (previewId: string) => ({
    type: 'project.revert.apply' as const, projectId: project.id, previewId, requestId: randomUUID(),
  });
  const recovery = async (result: ProjectRevertResult) => {
    assert.ok(result.recoveryPath);
    return fs.readFile(join(root, ...result.recoveryPath.split('/')), 'utf8');
  };
  return { root, profile, target, index, core, project, boot, preview, command, recovery, git };
}

test('previews exact index bytes, leaves the index intact and replays a durable outcome after restart', async t => {
  const setup = await fixture(t);
  if (!setup) return;
  const { boot, core, index, preview, target, command, recovery } = setup;
  const before = await fs.readFile(index);
  const checked = await preview();
  assert.match(checked.patch, /^-Рабочая версия А\n\+Версия в индексе$/m);
  assert.equal(checked.beforeSha256, createHash('sha256').update(current).digest('hex'));
  assert.equal(checked.afterSha256, createHash('sha256').update(indexed).digest('hex'));
  assert.deepEqual(await fs.readdir(dirname(target)), [segments.at(-1)]);
  assert.equal(await fs.readFile(target, 'utf8'), current);
  const request = command(checked.previewId);
  assert.equal(isDesktopRequest(request), true);
  const [outcome, repeated] = await Promise.all([core.handle(request), core.handle(request)]);
  assert.ok('kind' in outcome && outcome.kind === 'file_revert_result' && outcome.status === 'applied', JSON.stringify(outcome));
  assert.deepEqual(repeated, outcome);
  assert.equal(await recovery(outcome), current);
  assert.equal(await fs.readFile(target, 'utf8'), indexed);
  assert.deepEqual(await fs.readFile(index), before);
  await core.close();
  const reopened = boot();
  await fs.writeFile(target, external);
  assert.deepEqual(await reopened.handle(request), outcome);
  assert.equal(await fs.readFile(target, 'utf8'), external);
});

test('refuses same-size human changes, updated index blobs and paths outside scope', async t => {
  const setup = await fixture(t);
  if (!setup) return;
  const { core, project, root, target, git, preview, command } = setup;
  const checked = await preview();
  assert.equal(Buffer.byteLength(current), Buffer.byteLength(external));
  await fs.writeFile(target, external);
  const first = await core.handle(command(checked.previewId));
  assert.ok('kind' in first && first.kind === 'file_revert_result' && first.status === 'conflict');
  assert.equal(await fs.readFile(target, 'utf8'), external);
  assert.deepEqual(await fs.readdir(dirname(target)), [segments.at(-1)]);

  const next = await preview();
  await fs.writeFile(target, 'Изменённый индекс\n');
  await git('add', '--all');
  await fs.writeFile(target, external);
  const second = await core.handle(command(next.previewId));
  assert.ok('kind' in second && second.kind === 'file_revert_result' && second.status === 'conflict');
  assert.equal(await fs.readFile(target, 'utf8'), external);
  for (const path of [['..', 'test'], ['.git', 'index'], ['file:stream'], ['.pi-pa-revert-foreign', 'original']]) {
    assert.equal(isDesktopRequest({ type: 'project.revert.preview', projectId: project.id, segments: path }), false);
  }
  await fs.writeFile(join(root, 'untracked.txt'), 'untracked');
  const untracked = await core.handle({ type: 'project.revert.preview', projectId: project.id, segments: ['untracked.txt'] });
  assert.ok('kind' in untracked && untracked.kind === 'file_revert_preview' && untracked.status === 'unsupported');
  await fs.writeFile(target, Buffer.from([0x41, 0, 0x42]));
  const binary = await core.handle({ type: 'project.revert.preview', projectId: project.id, segments });
  assert.ok('kind' in binary && binary.kind === 'file_revert_preview' && binary.status === 'unsupported');
});

test('retains the human write that races the final target move', async t => {
  const setup = await fixture(t);
  if (!setup) return;
  const { core, preview, target, command, recovery } = setup;
  const checked = await preview();
  const rename = fs.rename;
  t.mock.method(fs, 'rename', async (source: string, destination: string) => {
    if (relative(source, target) === '') await fs.writeFile(target, external);
    return rename(source, destination);
  });
  const outcome = await core.handle(command(checked.previewId));
  assert.ok('kind' in outcome && outcome.kind === 'file_revert_result' && outcome.status === 'conflict', JSON.stringify(outcome));
  assert.equal(await fs.readFile(target, 'utf8'), external);
  assert.equal(await recovery(outcome), external);
  assert.equal((await fs.stat(target)).nlink, 1);
});

test('publishes exclusively when an editor recreates the destination', async t => {
  const setup = await fixture(t);
  if (!setup) return;
  const { core, preview, target, command, recovery } = setup;
  const checked = await preview();
  const link = fs.link;
  t.mock.method(fs, 'link', async (source: string, destination: string) => {
    if (relative(destination, target) === '') await fs.writeFile(target, external, { flag: 'wx' });
    return link(source, destination);
  });
  const outcome = await core.handle(command(checked.previewId));
  assert.ok('kind' in outcome && outcome.kind === 'file_revert_result' && outcome.status === 'conflict', JSON.stringify(outcome));
  assert.equal(await fs.readFile(target, 'utf8'), external);
  assert.equal(await recovery(outcome), current);
});

test('preserves both versions after a simulated lost publication acknowledgement', async t => {
  const setup = await fixture(t);
  if (!setup) return;
  const { core, preview, target, command, recovery } = setup;
  const checked = await preview();
  const link = fs.link;
  t.mock.method(fs, 'link', async (source: string, destination: string) => {
    await link(source, destination);
    if (relative(destination, target) === '') throw Object.assign(new Error('Unconfirmed completion'), { code: 'EIO' });
  });
  const request = command(checked.previewId);
  const outcome = await core.handle(request);
  assert.ok('kind' in outcome && outcome.kind === 'file_revert_result' && outcome.status === 'unknown', JSON.stringify(outcome));
  assert.equal(await fs.readFile(target, 'utf8'), indexed);
  assert.equal(await recovery(outcome), current);
  assert.deepEqual(await core.handle(request), outcome);
});

test('exposes an interrupted move for read-only recovery without replaying on restart', async t => {
  const setup = await fixture(t);
  if (!setup) return;
  const { boot, core, profile, project, preview, target, command, recovery } = setup;
  const checked = await preview();
  const request = command(checked.previewId);
  await core.close();
  const directory = join(dirname(target), '.pi-pa-revert-' + checked.previewId);
  await fs.mkdir(directory);
  await fs.rename(target, join(directory, 'original'));
  const database = new DatabaseSync(join(profile, 'state.sqlite'));
  try {
    database.prepare(`INSERT INTO project_file_reverts
      (project_id, preview_id, request_id, path, before_hash, after_hash, status) VALUES (?, ?, ?, ?, ?, ?, 'moving')`)
      .run(project.id, checked.previewId, request.requestId, segments.join('/'), checked.beforeSha256, checked.afterSha256);
  } finally { database.close(); }
  const reopened = boot();
  const outcome = await reopened.handle(request);
  assert.ok('kind' in outcome && outcome.kind === 'file_revert_result' && outcome.status === 'unknown', JSON.stringify(outcome));
  assert.equal(await recovery(outcome), current);
  await assert.rejects(fs.stat(target), { code: 'ENOENT' });
  assert.deepEqual(await reopened.handle(request), outcome);
  const status = await reopened.handle({ type: 'project.revert.preview', projectId: project.id, segments });
  assert.ok('kind' in status && status.kind === 'file_revert_preview' && status.status === 'recovery');
  assert.equal(status.recoveryPath, outcome.recoveryPath);
});
