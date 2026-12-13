const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { once } = require('node:events');
const { mkdir, mkdtemp, readFile, realpath, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, isAbsolute, join, relative: relativePath, resolve } = require('node:path');
const { promisify } = require('node:util');
const { _electron: electron } = require('playwright-core');

const repo = resolve(__dirname, '../..');
const executeGit = promisify(execFile);
const folder = 'docs';
const file = 'revert.txt';
const relative = `${folder}/${file}`;
const staged = 'R11_STAGED_TARGET\n';
const working = 'R11_WORKTREE_AAA\n';
const simultaneous = 'R11_WORKTREE_BBB\n';
const afterRestart = 'R11_NEW_EDIT_AFTER_RESTART\n';
const neighborWorking = 'R11_OTHER_WORKTREE\n';

async function seedRepo(project, env) {
  await mkdir(join(project, folder), { recursive: true });
  const git = (...args) => executeGit('git', [
    '-c', 'user.name=Desktop fixture', '-c', 'user.email=fixture@example.invalid', ...args,
  ], { cwd: project, env, windowsHide: true });
  await git('init', '--quiet');
  await git('config', '--local', 'core.autocrlf', 'false');
  const selected = join(project, folder, file);
  const neighbor = join(project, 'other.txt');
  const index = join(project, '.git', 'index');
  await writeFile(selected, 'R11_HEAD_ORIGINAL\n', 'utf8');
  await writeFile(neighbor, 'R11_OTHER_HEAD\n', 'utf8');
  await git('add', '--', relative, 'other.txt');
  await git('commit', '--quiet', '-m', 'Initial fixture');
  await writeFile(selected, staged, 'utf8');
  await writeFile(neighbor, 'R11_OTHER_STAGED\n', 'utf8');
  await git('add', '--', relative, 'other.txt');
  await writeFile(selected, working, 'utf8');
  await writeFile(neighbor, neighborWorking, 'utf8');
  return { selected, neighbor, index, indexBytes: await readFile(index) };
}

async function verifyDisk(paths, expected) {
  const [selected, neighbor, index] = await Promise.all([
    readFile(paths.selected), readFile(paths.neighbor), readFile(paths.index),
  ]);
  assert.deepEqual(selected, Buffer.from(expected));
  assert.deepEqual(neighbor, Buffer.from(neighborWorking));
  assert.deepEqual(index, paths.indexBytes);
}

function files(page) {
  return page.getByRole('region', { name: 'Файлы проекта', exact: true });
}

async function selectFile(page) {
  const panel = files(page);
  const entries = panel.getByRole('list', { name: 'Файлы и папки', exact: true });
  await entries.getByRole('button', { name: folder, exact: true }).click();
  await entries.getByRole('button', { name: file, exact: true }).click();
  return panel.getByRole('figure', { name: 'Предпросмотр файла', exact: true });
}

async function previewRevert(page, preview) {
  await preview.getByRole('button', { name: 'Восстановить из индекса', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Восстановление из индекса', exact: true });
  await dialog.waitFor();
  return dialog;
}

function confirm(dialog) {
  return dialog.getByRole('button', { name: 'Подтвердить восстановление', exact: true });
}

async function verifyPlan(dialog, before) {
  await confirm(dialog).waitFor();
  await dialog.getByText(relative, { exact: true }).waitFor();
  const patch = await dialog.getByLabel('Изменения при восстановлении', { exact: true }).textContent();
  assert.ok(patch.split('\n').includes(`-${before.trim()}`));
  assert.ok(patch.split('\n').includes(`+${staged.trim()}`));
  assert.equal(patch.includes('R11_HEAD_ORIGINAL'), false);
}

async function dismiss(dialog, action) {
  await dialog.getByRole('button', { name: action, exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
}

async function observeApply(app) {
  await app.evaluate((_, path) => {
    const projectRequire = process.getBuiltinModule('node:module').createRequire(path);
    const { CoreClient } = projectRequire(path);
    const request = CoreClient.prototype.request;
    globalThis.pipaFixtureApplies = [];
    CoreClient.prototype.request = async function (command) {
      const result = await request.call(this, command);
      if (command.type === 'project.revert.apply') globalThis.pipaFixtureApplies.push({ command, result });
      return result;
    };
  }, join(repo, 'dist/apps/desktop/main/core-client.js'));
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
  const temporary = await realpath(tmpdir());
  const root = await mkdtemp(join(temporary, 'pi-pa-desktop-revert-'));
  const project = join(root, 'Git project');
  const profile = join(root, 'profile');
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_'))),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_OPTIONAL_LOCKS: '0',
  };
  let app;
  async function launch() {
    app = await electron.launch({
      executablePath: require('electron'), args: [repo], cwd: repo,
      env: { ...env, PIPA_PROFILE_DIR: profile }, timeout: 20_000,
    });
    const page = await require('./russian-window.cjs')(app);
    page.setDefaultTimeout(12_000);
    return page;
  }

  try {
    const paths = await seedRepo(project, env);
    const page = await launch();
    await observeApply(app);
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, project);
    await page.getByRole('button', { name: 'Открыть папку' }).click();
    const preview = await selectFile(page);
    await preview.locator('pre').waitFor();
    assert.equal(await preview.locator('pre').textContent(), working);

    const cancelPlan = await previewRevert(page, preview);
    await verifyPlan(cancelPlan, working);
    await dismiss(cancelPlan, 'Отмена');
    await verifyDisk(paths, working);
    assert.deepEqual(await app.evaluate(() => globalThis.pipaFixtureApplies), []);

    const stalePlan = await previewRevert(page, preview);
    await verifyPlan(stalePlan, working);
    assert.equal(Buffer.byteLength(simultaneous), Buffer.byteLength(working));
    await writeFile(paths.selected, simultaneous, 'utf8');
    await confirm(stalePlan).click();
    await stalePlan.getByRole('alert').filter({ hasText: /изменил|конфликт/i }).waitFor();
    await verifyDisk(paths, simultaneous);
    await dismiss(stalePlan, 'Закрыть');

    const freshPlan = await previewRevert(page, preview);
    await verifyPlan(freshPlan, simultaneous);
    await confirm(freshPlan).click();
    await freshPlan.getByRole('status').filter({ hasText: /файл восстановлен/i }).waitFor();
    await verifyDisk(paths, staged);
    const [conflict, applied] = await app.evaluate(() => globalThis.pipaFixtureApplies);
    assert.equal(conflict.result.status, 'conflict');
    assert.equal(applied.result.status, 'applied');
    assert.notEqual(applied.command.requestId, conflict.command.requestId);
    const recovery = resolve(project, applied.result.recoveryPath);
    const relativeRecovery = relativePath(project, recovery);
    assert.ok(relativeRecovery && !isAbsolute(relativeRecovery) && !relativeRecovery.startsWith('..'));
    assert.equal(await readFile(recovery, 'utf8'), simultaneous);
    await dismiss(freshPlan, 'Закрыть');
    await preview.locator('pre').and(preview.getByText(staged.trim(), { exact: true })).waitFor();

    await closeApp(app);
    app = undefined;
    const reopened = await launch();
    const restoredFile = await selectFile(reopened);
    await restoredFile.locator('pre').waitFor();
    assert.equal(await restoredFile.locator('pre').textContent(), staged);
    await verifyDisk(paths, staged);
    await writeFile(paths.selected, afterRestart, 'utf8');
    const replay = await reopened.evaluate(command => window.piPa.request(command), applied.command);
    assert.deepEqual(replay, applied.result);
    await verifyDisk(paths, afterRestart);
    assert.equal(await readFile(recovery, 'utf8'), simultaneous);
    console.log('Electron verified Git index restore preview, cancellation, a conflicting edit, isolated replacement and idempotent restart.');
  } finally {
    try { await closeApp(app); }
    finally {
      const target = await realpath(root);
      if (dirname(target) === temporary && basename(target).startsWith('pi-pa-desktop-revert-')) {
        await rm(target, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
