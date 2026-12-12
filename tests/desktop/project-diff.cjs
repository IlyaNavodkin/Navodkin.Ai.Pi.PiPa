const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { mkdir, mkdtemp, readFile, realpath, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { dirname, join, resolve } = require('node:path');
const { promisify } = require('node:util');
const { _electron } = require('playwright-core');

const repo = resolve(__dirname, '../..');
const executeGit = promisify(execFile);

async function openPanel(page, name) {
  const toggle = page.getByRole('group', { name: 'Боковые панели' }).getByRole('button', { name, exact: true });
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
}

async function openProject(app, page, folder) {
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, folder);
  await openPanel(page, 'Навигация');
  await page.getByRole('button', { name: 'Открыть папку' }).click();
  await openPanel(page, 'Контекст');
}

async function main() {
  const temporary = await realpath(tmpdir());
  const fixture = await mkdtemp(join(temporary, 'pipa-git-desktop-'));
  const project = join(fixture, 'Git Project');
  const nonrepo = join(fixture, 'Plain Project');
  const file = join(project, 'change.txt');
  const index = join(project, '.git', 'index');
  let app;
  try {
    await Promise.all([mkdir(project), mkdir(nonrepo)]);
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_'))),
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    };
    const git = (...args) => executeGit('git', [
      '-c', 'user.name=Desktop fixture', '-c', 'user.email=fixture@example.invalid', ...args,
    ], { cwd: project, env });
    await git('init', '--quiet');
    await writeFile(file, 'BASE_VERSION\n');
    await git('add', 'change.txt');
    await git('commit', '--quiet', '-m', 'Initial');
    await writeFile(file, 'INDEX_VERSION\n');
    await git('add', 'change.txt');
    await writeFile(file, 'WORKTREE_VERSION\n');
    const initialIndex = await readFile(index);

    app = await _electron.launch({
      executablePath: require('electron'),
      args: [repo],
      cwd: repo,
      env: { ...process.env, PIPA_PROFILE_DIR: join(fixture, 'profile') },
      timeout: 20_000,
    });
    const page = await require('./workflow-window.cjs')(app);
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', failure => errors.push(failure.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    await openProject(app, page, project);
    await page.getByRole('group', { name: 'Инструменты контекста' }).getByRole('button', { name: 'Diff', exact: true }).click();
    const panel = page.getByRole('region', { name: 'Изменения Git' });
    const patch = panel.locator('pre[aria-label="Текст изменений"]');
    await patch.getByText('+WORKTREE_VERSION', { exact: true }).waitFor();
    assert.match(await patch.textContent(), /-INDEX_VERSION\n\+WORKTREE_VERSION/);
    await panel.getByRole('button', { name: 'Подготовленные', exact: true }).click();
    await patch.getByText('+INDEX_VERSION', { exact: true }).waitFor();
    assert.match(await patch.textContent(), /-BASE_VERSION\n\+INDEX_VERSION/);
    await panel.getByRole('button', { name: 'Неподготовленные', exact: true }).click();
    await patch.getByText('+WORKTREE_VERSION', { exact: true }).waitFor();
    await writeFile(file, 'REFRESHED_VERSION\n');
    await panel.getByRole('button', { name: 'Обновить изменения' }).click();
    await patch.getByText('+REFRESHED_VERSION', { exact: true }).waitFor();
    await openProject(app, page, nonrepo);
    await panel.getByText('В выбранной папке нет репозитория Git.', { exact: false }).waitFor();
    assert.equal(await patch.count(), 0);
    assert.deepEqual(await readFile(index), initialIndex);
    assert.equal(await readFile(file, 'utf8'), 'REFRESHED_VERSION\n');
    assert.deepEqual(errors, []);
    console.log('Git diff passed in Electron with staged and unstaged changes, refresh, non-repository switch and an unchanged index.');
  } finally {
    try { if (app) await app.close(); }
    finally {
      const target = await realpath(fixture);
      assert.equal(dirname(target), temporary);
      await rm(target, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

main().catch(failure => {
  console.error(failure);
  process.exitCode = 1;
});
