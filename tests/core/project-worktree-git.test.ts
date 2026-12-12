import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { watch } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { readProjectDiff, readProjectIndexBlob } from '../../packages/core/project-diff';
import { materializeProjectWorktree, previewProjectWorktreeHead, ProjectWorktreeGitError } from '../../packages/core/project-worktree-git';

const exec = promisify(execFile);
const signal = () => new AbortController().signal;
const winX64 = { skip: process.platform !== 'win32' || process.arch !== 'x64', timeout: 45_000 };

async function fixture(t: TestContext) {
  const temp = await realpath(tmpdir());
  const base = await mkdtemp(join(temp, 'pipa-worktree-test-'));
  t.after(async () => {
    const target = await realpath(base);
    assert.equal(dirname(target), temp);
    assert.ok(basename(target).startsWith('pipa-worktree-test-'));
    await rm(target, { recursive: true, force: true, maxRetries: 3 });
  });
  const root = join(base, 'Исходный проект');
  const owned = join(base, 'owned');
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_'))),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: 'NUL', GIT_TERMINAL_PROMPT: '0',
  };
  await Promise.all([mkdir(root), mkdir(owned)]);
  const launch = (cwd: string, args: string[]) => exec('git.exe', [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.autocrlf=false', ...args,
  ], { cwd, env, windowsHide: true, timeout: 10_000 });
  const gitAt = async (cwd: string, ...args: string[]) => (await launch(cwd, args)).stdout;
  const git = (...args: string[]) => gitAt(root, ...args);
  const gitInput = async (input: Uint8Array | string, ...args: string[]) => {
    const process = launch(root, args);
    process.child.stdin?.on('error', () => undefined);
    process.child.stdin?.end(input);
    return (await process).stdout.trim();
  };
  try { await git('--version'); }
  catch (failure) {
    if (failure instanceof Error && 'code' in failure && failure.code === 'ENOENT') { t.skip('Git is not installed'); return; }
    throw failure;
  }
  await git('init', '--quiet', '--object-format=sha1');
  return { root, owned, gitAt, git, gitInput };
}

function reason(expected: ProjectWorktreeGitError['reason']) {
  return (error: unknown) => error instanceof ProjectWorktreeGitError && error.reason === expected;
}

test('copies exactly the pinned commit into independent detached projects and leaves the source untouched', winX64, async t => {
  const setup = await fixture(t);
  if (!setup) return;
  const { root, owned, git, gitAt } = setup;
  const filename = 'проверка [1].txt';
  await writeFile(join(root, filename), 'committed\n');
  await writeFile(join(root, '.gitattributes'), '*.txt filter=blocked\n');
  await git('add', '--all');
  await git('commit', '--quiet', '-m', 'Pinned commit');
  await git('pack-refs', '--all');
  await git('gc', '--quiet');
  const commit = await previewProjectWorktreeHead(root, signal());
  assert.equal(commit, (await git('rev-parse', 'HEAD')).trim());
  await writeFile(join(root, filename), 'staged\n');
  await git('add', '--', filename);
  await writeFile(join(root, filename), 'dirty\n');
  await writeFile(join(root, 'untracked.txt'), 'outside pinned commit\n');
  await git('config', 'filter.blocked.smudge', 'echo production-copy-must-not-run');
  await git('config', 'filter.blocked.required', 'true');
  await git('config', 'core.fsmonitor', 'production-copy-must-not-run');
  const metadata = ['HEAD', 'index', 'config', 'packed-refs'];
  const before = await Promise.all(metadata.map(name => readFile(join(root, '.git', name))));

  const first = join(owned, 'Копия 1');
  const second = join(owned, 'Копия 2');
  for (const destination of [first, second]) {
    await materializeProjectWorktree(root, commit, destination, signal());
    assert.equal((await readFile(join(destination, '.git', 'HEAD'), 'utf8')).trim(), commit);
    assert.equal(await readFile(join(destination, filename), 'utf8'), 'committed\n');
    assert.equal(await gitAt(destination, 'remote'), '');
    await assert.rejects(stat(join(destination, '.git', 'objects', 'info', 'alternates')), { code: 'ENOENT' });
    await assert.rejects(stat(join(destination, 'untracked.txt')), { code: 'ENOENT' });
  }
  await writeFile(join(first, filename), 'modified in first copy\n');
  const diff = await readProjectDiff(first, 'unstaged', signal());
  assert.ok(diff.status === 'ok', JSON.stringify(diff));
  assert.match(diff.text, /^-committed\n\+modified in first copy$/m);
  const index = await readProjectIndexBlob(first, [filename], signal());
  assert.ok(index.status === 'ok');
  assert.equal(index.bytes.toString(), 'committed\n');
  assert.equal(await readFile(join(second, filename), 'utf8'), 'committed\n');
  assert.equal(await readFile(join(root, filename), 'utf8'), 'dirty\n');
  assert.deepEqual(await Promise.all(metadata.map(name => readFile(join(root, '.git', name)))), before);
  await assert.rejects(stat(join(root, '.git', 'worktrees')), { code: 'ENOENT' });
});

test('stale HEAD, cancellation and an overlapping destination create no checkout', winX64, async t => {
  const setup = await fixture(t);
  if (!setup) return;
  const { root, owned, git } = setup;
  await git('commit', '--quiet', '--allow-empty', '-m', 'First');
  const first = await previewProjectWorktreeHead(root, signal());
  await git('commit', '--quiet', '--allow-empty', '-m', 'Second');
  const second = await previewProjectWorktreeHead(root, signal());
  const destination = join(owned, 'should-not-exist');
  await assert.rejects(materializeProjectWorktree(root, first, destination, signal()), reason('stale'));
  await assert.rejects(materializeProjectWorktree(root, second, destination, AbortSignal.abort()), reason('cancelled'));
  await assert.rejects(materializeProjectWorktree(root, second, join(root, 'nested'), signal()), reason('unsupported'));
  await assert.rejects(stat(destination), { code: 'ENOENT' });
  await assert.rejects(stat(join(root, 'nested')), { code: 'ENOENT' });
});

test('rejects unsafe Git tree entries and oversized content before creating a destination', winX64, async t => {
  const setup = await fixture(t);
  if (!setup) return;
  const { root, owned, git, gitInput } = setup;
  await git('commit', '--quiet', '--allow-empty', '-m', 'Base');
  const base = (await git('rev-parse', 'HEAD')).trim();
  const blob = await gitInput('fixture\n', 'hash-object', '-w', '--stdin');
  const large = await gitInput(Buffer.alloc(16 * 1024 * 1024 + 1), 'hash-object', '-w', '--stdin');
  const entries = {
    symlink: [`120000 blob ${blob}\tlink`],
    gitlink: [`160000 commit ${base}\tmodule`],
    device: [`100644 blob ${blob}\tCON.txt`],
    alias: [`100644 blob ${blob}\tgit~1`],
    collision: [`100644 blob ${blob}\tFile.txt`, `100644 blob ${blob}\tfile.txt`],
    oversized: [`100644 blob ${large}\tlong.bin`],
  };

  for (const [name, treeEntries] of Object.entries(entries)) {
    await t.test(name, async () => {
      const tree = await gitInput(treeEntries.join('\0') + '\0', 'mktree', '-z');
      const commit = (await git('commit-tree', tree, '-m', name)).trim();
      await git('update-ref', 'HEAD', commit);
      const destination = join(owned, name);
      await assert.rejects(materializeProjectWorktree(root, commit, destination, signal()),
        reason(name === 'oversized' ? 'limit' : 'unsupported'));
      await assert.rejects(stat(destination), { code: 'ENOENT' });
      assert.equal((await git('rev-parse', 'HEAD')).trim(), commit);
    });
  }
});

test('preserves the owned destination after cancellation observes its creation', winX64, async t => {
  const setup = await fixture(t);
  if (!setup) return;
  const { root, owned, git } = setup;
  await git('commit', '--quiet', '--allow-empty', '-m', 'Cancellation fixture');
  const commit = await previewProjectWorktreeHead(root, signal());
  const destination = join(owned, 'incomplete');
  const controller = new AbortController();
  const watcher = watch(owned, { persistent: false }, (_change, filename) => {
    if (filename === 'incomplete') controller.abort();
  });
  try { await assert.rejects(materializeProjectWorktree(root, commit, destination, controller.signal), reason('unknown')); }
  finally { watcher.close(); }
  assert.ok((await stat(destination)).isDirectory());
  assert.equal((await git('rev-parse', 'HEAD')).trim(), commit);
});
