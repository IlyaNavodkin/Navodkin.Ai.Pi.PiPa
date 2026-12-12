import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, rmdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { isDesktopRequest, type Project } from '../../packages/contracts';
import { MAX_PROJECT_DIFF_BYTES } from '../../packages/contracts/project-diff';
import { Core } from '../../packages/core/core';
import { readProjectDiff } from '../../packages/core/project-diff';

const executeGit = promisify(execFile);

async function fixture(t: TestContext) {
  const temporary = await realpath(tmpdir());
  const base = await mkdtemp(join(temporary, 'pipa-git-test-'));
  t.after(async () => {
    const target = await realpath(base);
    assert.equal(dirname(target), temporary);
    await rm(target, { recursive: true, force: true, maxRetries: 2 });
  });
  return base;
}

async function initialize(t: TestContext, root: string): Promise<((...args: string[]) => Promise<string>) | undefined> {
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_'))),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  };
  const git = async (...args: string[]) =>
    (await executeGit('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: root, env })).stdout;
  try { await git('--version'); }
  catch (failure) {
    if (failure instanceof Error && 'code' in failure && failure.code === 'ENOENT') {
      t.skip('Git is not installed');
      return undefined;
    }
    throw failure;
  }
  await git('init', '--quiet');
  return git;
}

const signal = () => new AbortController().signal;

test('reads staged and unstaged patches through Core without touching index or working files', async t => {
  const base = await fixture(t);
  const root = join(base, 'working project');
  await mkdir(root);
  const git = await initialize(t, root);
  if (!git) return;
  const file = join(root, 'hello.txt');
  await writeFile(file, 'original\n');
  await git('add', 'hello.txt');
  await git('commit', '--quiet', '-m', 'Initial');
  await writeFile(file, 'staged line\n');
  await git('add', 'hello.txt');
  await writeFile(file, 'workspace line\n');
  const index = join(root, '.git', 'index');
  const before = await readFile(index);
  const core = new Core(join(base, 'profile'), async () => { throw new Error('Pi is not used for a Git diff'); }, () => {});
  try {
    const project = await core.handle({ type: 'project.create', root }) as Project;
    const command = { type: 'project.diff.read', projectId: project.id, mode: 'staged' } as const;
    assert.equal(isDesktopRequest(command), true);
    assert.equal(isDesktopRequest({ ...command, mode: 'unknown' }), false);
    const [staged, unstaged] = await Promise.all([core.handle(command), core.handle({ ...command, mode: 'unstaged' })]);
    assert.ok('kind' in staged && staged.kind === 'git_diff' && staged.status === 'ok', JSON.stringify(staged));
    assert.ok('kind' in unstaged && unstaged.kind === 'git_diff' && unstaged.status === 'ok', JSON.stringify(unstaged));
    assert.match(staged.text, /^-original\n\+staged line$/m);
    assert.match(unstaged.text, /^-staged line\n\+workspace line$/m);
    assert.deepEqual(await readFile(index), before);
    assert.equal(await readFile(file, 'utf8'), 'workspace line\n');
  } finally { await core.close(); }
});

test('ignores repository executable configuration and bounds diff output', async t => {
  const root = await fixture(t);
  const git = await initialize(t, root);
  if (!git) return;
  await writeFile(join(root, 'file.txt'), 'original\n');
  await git('add', 'file.txt');
  await git('commit', '--quiet', '-m', 'Initial');
  const marker = join(root, 'executed-by-git');
  await git('config', 'filter.fixture.clean', 'echo sandbox >> executed-by-git; cat');
  await git('config', 'diff.fixture.textconv', 'echo sandbox >> executed-by-git; cat');
  await git('config', 'diff.external', 'echo sandbox >> executed-by-git');
  await git('config', 'core.fsmonitor', './must-not-run');
  await writeFile(join(root, '.gitattributes'), '*.txt filter=fixture diff=fixture\n');
  await writeFile(join(root, 'file.txt'), 'large update\n'.repeat(MAX_PROJECT_DIFF_BYTES / 4));
  const result = await readProjectDiff(root, 'unstaged', signal());
  assert.ok(result.status === 'ok', JSON.stringify(result));
  assert.equal(result.truncated, true);
  assert.ok(Buffer.byteLength(result.text) <= MAX_PROJECT_DIFF_BYTES);
  assert.match(result.text, /\+large update/);
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
});

test('classifies non-repositories and rejects linked or externally shared metadata', async t => {
  const root = await fixture(t);
  assert.deepEqual(await readProjectDiff(root, 'unstaged', signal()), { kind: 'git_diff', status: 'no_repository' });
  await writeFile(join(root, '.git'), 'gitdir: ../outside\n');
  assert.deepEqual(await readProjectDiff(root, 'unstaged', signal()), { kind: 'git_diff', status: 'unsupported_repository' });
  const project = join(root, 'regular');
  const target = join(root, 'linked');
  await Promise.all([mkdir(project), mkdir(target)]);
  const git = await initialize(t, project);
  if (!git) return;
  await symlink(join(project, '.git'), join(target, '.git'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual(await readProjectDiff(target, 'staged', signal()), { kind: 'git_diff', status: 'unsupported_repository' });
  await writeFile(join(project, '.git', 'objects', 'info', 'alternates'), join(root, 'outside'));
  assert.deepEqual(await readProjectDiff(project, 'staged', signal()), { kind: 'git_diff', status: 'unsupported_repository' });
});

test('handles an unborn branch, packed refs and a working-tree junction', async t => {
  const base = await fixture(t);
  const root = join(base, 'project');
  const outside = join(base, 'outside');
  const directory = join(root, 'src');
  await Promise.all([mkdir(directory, { recursive: true }), mkdir(outside)]);
  const git = await initialize(t, root);
  if (!git) return;
  assert.deepEqual(await readProjectDiff(root, 'staged', signal()), {
    kind: 'git_diff', status: 'ok', text: '', truncated: false,
  });
  await writeFile(join(directory, 'file.txt'), 'new file\n');
  await git('add', 'src/file.txt');
  const first = await readProjectDiff(root, 'staged', signal());
  assert.ok(first.status === 'ok', JSON.stringify(first));
  assert.match(first.text, /\+new file/);
  await git('commit', '--quiet', '-m', 'Initial');
  await git('pack-refs', '--all');
  await git('gc', '--quiet');
  assert.deepEqual(await readProjectDiff(root, 'staged', signal()), {
    kind: 'git_diff', status: 'ok', text: '', truncated: false,
  });
  await writeFile(join(outside, 'file.txt'), 'outside file\n');
  await rm(join(directory, 'file.txt'));
  await rmdir(directory);
  await symlink(outside, directory, process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual(await readProjectDiff(root, 'unstaged', signal()), { kind: 'git_diff', status: 'unsupported_repository' });
});
