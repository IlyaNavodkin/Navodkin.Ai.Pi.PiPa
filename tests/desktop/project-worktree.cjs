const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { once } = require('node:events');
const { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, join, relative, resolve } = require('node:path');
const { promisify } = require('node:util');
const { _electron: electron } = require('playwright-core');
const { createPiFixture } = require('../../spikes/pi/r04.cjs');

const repo = resolve(__dirname, '../..');
const prefix = 'pi-pa-desktop-worktree-';
const file = 'fixture note.txt';
const committed = 'R14_COMMITTED_CONTENT';
const staged = 'R14_STAGED_SOURCE';
const dirty = 'R14_UNSTAGED_SOURCE';
const firstEdit = 'R14_FIRST_COPY_ONLY';
const message = 'PIPA_R14_READ_SECOND_WORKTREE';
const reply = 'PIPA_R14_SECOND_WORKTREE_READ_DONE';
const executeGit = promisify(execFile);

function request(page, command) {
  return page.evaluate(input => window.piPa.request(input), command);
}

function gitFixture(root, environment) {
  const env = {
    ...Object.fromEntries(Object.entries(environment).filter(([key]) => !key.toUpperCase().startsWith('GIT_'))),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: 'NUL', GIT_OPTIONAL_LOCKS: '0',
  };
  return async (...args) => {
    const output = await executeGit('git', [
      '-c', 'user.name=Desktop fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.autocrlf=false', ...args,
    ], { cwd: root, env, windowsHide: true, timeout: 8000 });
    return output.stdout.trim();
  };
}

async function seed(root, git) {
  await mkdir(root);
  await git('init', '--quiet', '--object-format=sha1', '--initial-branch=main');
  await writeFile(join(root, file), committed + '\n');
  await git('add', '--', file);
  await git('commit', '--quiet', '-m', 'Initial worktree fixture');
  await writeFile(join(root, file), staged + '\n');
  await git('add', '--', file);
  await writeFile(join(root, file), dirty + '\n');
}

async function inspectSource(root, git) {
  return {
    content: await readFile(join(root, file)),
    index: await readFile(join(root, '.git', 'index')),
    head: await readFile(join(root, '.git', 'HEAD')),
    refs: await git('for-each-ref', '--format=%(refname) %(objectname)'),
    gitEntries: (await readdir(join(root, '.git'))).sort(),
  };
}

async function openPanel(page, name) {
  const toggle = page.getByRole('group', { name: 'Боковые панели' }).getByRole('button', { name, exact: true });
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
}

function selectedProject(page, project) {
  return page.getByRole('button', { name: project.title, exact: true }).and(page.locator('.project-button[aria-current=true]'));
}

async function openProject(page, project) {
  await page.getByRole('button', { name: project.title, exact: true }).and(page.locator('.project-button')).click();
  await selectedProject(page, project).waitFor();
}

function confirm(dialog) {
  return dialog.getByRole('button', { name: 'Создать из коммита', exact: true });
}

async function preview(page, source, oid) {
  await page.getByRole('button', { name: 'Создать Git worktree', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Отдельное рабочее дерево Git', exact: true });
  await confirm(dialog).waitFor();
  await dialog.getByText(source.title, { exact: true }).waitFor();
  assert.equal(await dialog.locator('code').textContent(), oid);
  return dialog;
}

async function recordCreates(app) {
  await app.evaluate((_, coreClientPath) => {
    const projectRequire = process.getBuiltinModule('node:module').createRequire(coreClientPath);
    const { CoreClient } = projectRequire(coreClientPath);
    const request = CoreClient.prototype.request;
    globalThis.worktreeCreates = [];
    CoreClient.prototype.request = async function (command) {
      const result = await request.call(this, command);
      if (command.type === 'project.worktree.create') globalThis.worktreeCreates.push({ command, result });
      return result;
    };
  }, join(repo, 'dist/apps/desktop/main/core-client.js'));
}

async function create(app, page, source, oid) {
  await openProject(page, source);
  const dialog = await preview(page, source, oid);
  await confirm(dialog).click();
  await dialog.waitFor({ state: 'hidden' });
  const recorded = await app.evaluate(() => globalThis.worktreeCreates.at(-1));
  assert.equal(recorded.command.projectId, source.id);
  assert.equal(recorded.command.baseOid, oid);
  assert.equal(recorded.result.status, 'ready');
  const { worktree } = recorded.result;
  assert.equal(worktree.sourceProjectId, source.id);
  assert.equal(worktree.baseOid, oid);
  const state = await request(page, { type: 'snapshot' });
  const project = state.projects.find(item => item.id === worktree.projectId);
  assert.ok(project);
  await selectedProject(page, project).waitFor();
  return { project, ...recorded };
}

async function openDiff(page) {
  await openPanel(page, 'Контекст');
  await page.getByRole('group', { name: 'Инструменты контекста' }).getByRole('button', { name: 'Diff', exact: true }).click();
  return page.getByRole('region', { name: 'Изменения Git', exact: true });
}

async function showReply(page) {
  const history = page.getByRole('list', { name: 'История чата', exact: true });
  const turn = history.locator('.turn[data-status=succeeded]').filter({ hasText: message });
  await turn.getByText(reply, { exact: true }).waitFor();
}

async function closeApp(app) {
  if (!app) return;
  const child = app.process();
  const signal = AbortSignal.timeout(20_000);
  try {
    await Promise.race([app.close(), once(signal, 'abort').then(() => { throw new Error('Electron quit timed out.'); })]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}

async function main() {
  assert.equal(process.platform, 'win32');
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, prefix));
  const profile = join(root, 'profile');
  const sourceRoot = join(root, 'Git project');
  const worktrees = join(profile, 'worktrees');
  let fixture;
  let app;
  async function launch() {
    app = await electron.launch({
      executablePath: require('electron'), args: [repo], cwd: repo,
      env: { ...fixture.environment, PIPA_PROFILE_DIR: profile }, timeout: 20_000,
    });
    const page = await app.firstWindow();
    page.setDefaultTimeout(12_000);
    return page;
  }

  try {
    fixture = await createPiFixture(root);
    const git = gitFixture(sourceRoot, fixture.environment);
    await seed(sourceRoot, git);
    const original = await inspectSource(sourceRoot, git);
    const oid = await git('rev-parse', 'HEAD');
    assert.match(oid, /^[a-f0-9]{40}$/);
    const page = await launch();
    await recordCreates(app);
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, sourceRoot);
    await openPanel(page, 'Навигация');
    await page.getByRole('button', { name: 'Открыть папку', exact: true }).click();
    await page.getByRole('button', { name: basename(sourceRoot), exact: true }).and(page.locator('.project-button[aria-current=true]')).waitFor();
    const [source] = (await request(page, { type: 'snapshot' })).projects;

    const first = await create(app, page, source, oid);
    const second = await create(app, page, source, oid);
    const copies = [first, second];
    for (const { project, result } of copies) {
      assert.equal(relative(await realpath(worktrees), await realpath(project.root)), result.worktree.worktreeId);
      assert.equal(await readFile(join(project.root, file), 'utf8'), committed + '\n');
      assert.equal(await gitFixture(project.root, fixture.environment)('rev-parse', 'HEAD'), oid);
      assert.equal((await readFile(join(project.root, '.git', 'HEAD'), 'utf8')).trim(), oid);
    }
    assert.notEqual(first.project.id, second.project.id);
    assert.deepEqual(await inspectSource(sourceRoot, git), original);

    await writeFile(join(first.project.root, file), firstEdit + '\n');
    await openProject(page, first.project);
    const diff = await openDiff(page);
    await diff.getByText('+' + firstEdit, { exact: true }).waitFor();
    assert.match(await diff.locator('pre').textContent(), new RegExp(`-${committed}\\n\\+${firstEdit}`));
    await openProject(page, second.project);
    await diff.getByText('Нет изменений в отслеживаемых файлах.', { exact: true }).waitFor();
    assert.equal(await readFile(join(second.project.root, file), 'utf8'), committed + '\n');
    assert.deepEqual(await inspectSource(sourceRoot, git), original);

    await page.getByRole('button', { name: 'Новый чат', exact: true }).click();
    await page.getByRole('textbox', { name: 'Сообщение для Pi', exact: true }).fill(message);
    await page.getByRole('button', { name: 'Отправить', exact: true }).click();
    const pending = await fixture.waitFor(1);
    assert.deepEqual(pending.users, [message]);
    pending.toolCall('call_r14_read_copy', 'read', { path: file });
    const continuation = await fixture.waitFor(2);
    const output = continuation.context.find(item => item.role === 'tool')?.text;
    assert.ok(output?.includes(committed));
    for (const forbidden of [staged, dirty, firstEdit]) assert.ok(!output.includes(forbidden));
    continuation.reply(reply);
    await showReply(page);
    const state = await request(page, { type: 'snapshot' });
    const chat = state.conversations.find(item => item.projectId === second.project.id);
    assert.ok(chat);

    await openProject(page, source);
    const outdated = await preview(page, source, oid);
    const tree = await git('rev-parse', 'HEAD^{tree}');
    const nextOid = await git('commit-tree', tree, '-p', oid, '-m', 'Move HEAD after worktree preview');
    await git('update-ref', 'HEAD', nextOid, oid);
    const moved = await inspectSource(sourceRoot, git);
    assert.notEqual(moved.refs, original.refs);
    assert.deepEqual(moved.index, original.index);
    assert.deepEqual(moved.content, original.content);
    await confirm(outdated).click();
    await outdated.getByText('Исходный коммит изменился. Проверьте новый коммит перед созданием.', { exact: true }).waitFor();
    const stale = await app.evaluate(() => globalThis.worktreeCreates.at(-1));
    assert.equal(stale.result.status, 'failed');
    assert.equal(stale.result.worktree.failure, 'stale');
    assert.equal(stale.result.worktree.baseOid, oid);
    await outdated.getByRole('button', { name: 'Проверить коммит снова', exact: true }).click();
    await confirm(outdated).waitFor();
    assert.equal(await outdated.locator('code').textContent(), nextOid);
    await outdated.getByRole('button', { name: 'Отмена', exact: true }).click();
    assert.deepEqual(await inspectSource(sourceRoot, git), moved);
    const expectedDirectories = copies.map(item => item.result.worktree.worktreeId).sort();
    assert.deepEqual((await readdir(worktrees)).sort(), expectedDirectories);

    await closeApp(app);
    app = undefined;
    const sessionDir = join(profile, 'sessions', chat.id);
    const sessions = (await readdir(sessionDir)).filter(name => name.endsWith('.jsonl'));
    assert.equal(sessions.length, 1);
    const [header] = (await readFile(join(sessionDir, sessions[0]), 'utf8')).split('\n');
    assert.equal(await realpath(JSON.parse(header).cwd), await realpath(second.project.root));

    const reopened = await launch();
    await openPanel(reopened, 'Навигация');
    await openProject(reopened, second.project);
    await showReply(reopened);
    await openProject(reopened, source);
    const log = await preview(reopened, source, nextOid);
    await log.getByRole('button', { name: 'Журнал рабочих деревьев', exact: true }).click();
    const attempts = log.getByRole('list', { name: 'Последние попытки', exact: true });
    await attempts.getByRole('listitem').filter({ hasText: 'Ошибка' }).waitFor();
    assert.equal(await attempts.getByRole('listitem').filter({ hasText: 'Создано' }).count(), 2);
    await log.getByRole('button', { name: 'Отмена', exact: true }).click();
    const journal = await request(reopened, { type: 'project.worktree.list', projectId: source.id });
    assert.equal(journal.kind, 'project_worktree_list');
    assert.deepEqual(journal.worktrees.map(item => item.worktreeId).sort(),
      [...expectedDirectories, stale.result.worktree.worktreeId].sort());
    const replay = await request(reopened, first.command);
    assert.deepEqual(replay, first.result);
    assert.deepEqual((await readdir(worktrees)).sort(), expectedDirectories);
    assert.equal((await request(reopened, { type: 'snapshot' })).projects.length, 3);
    assert.deepEqual(await inspectSource(sourceRoot, git), moved);
    assert.equal(fixture.count, 2);
    console.log('Electron verified two pinned Git worktrees, an independent diff and Pi cwd, stale HEAD rejection, and durable replay.');
  } finally {
    try { await closeApp(app); }
    finally {
      await fixture?.close();
      const target = await realpath(root);
      if (dirname(target) === base && basename(target).startsWith(prefix)) {
        await rm(target, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  }
}

module.exports = { closeApp, file, gitFixture, request, seed };

if (require.main === module) main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
