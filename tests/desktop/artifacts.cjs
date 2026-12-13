const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const { _electron } = require('playwright-core');

const repo = resolve(__dirname, '../..');

function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function textBytes(text) {
  return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text)]);
}

function request(page, command) {
  return page.evaluate(input => window.piPa.request(input), command);
}

async function openPanel(page, name) {
  const toggle = require('./shell-actions.cjs').panel(page, name);
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
}

async function chooseFolder(app, path) {
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
  }, path);
}

async function chooseSave(app, result) {
  await app.evaluate(({ dialog }, fixture) => {
    dialog.showSaveDialog = async (_window, options) => {
      globalThis.pipaArtifactSaveOptions = options;
      return fixture;
    };
  }, result);
}

async function selectProject(app, page, root) {
  await chooseFolder(app, root);
  await openPanel(page, 'Навигация');
  await page.getByRole('button', { name: 'Открыть папку', exact: true }).click();
  await openPanel(page, 'Контекст');
  const files = page.getByRole('region', { name: 'Файлы проекта', exact: true });
  await files.getByRole('button', { name: basename(root), exact: true }).waitFor();
  const snapshot = await request(page, { type: 'snapshot' });
  assert.equal(snapshot.projects.length, 1);
  return { files, projectId: snapshot.projects[0].id };
}

async function openHistory(page, name) {
  await page.getByRole('group', { name: 'Инструменты контекста' }).getByRole('button', { name: 'Артефакты', exact: true }).click();
  const history = page.getByRole('region', { name: 'Артефакты', exact: true });
  await history.getByRole('button').filter({ hasText: name }).click();
  return history;
}

async function closeApp(app) {
  if (!app) return;
  const child = app.process();
  const deadline = AbortSignal.timeout(20_000);
  try {
    await Promise.race([app.close(), once(deadline, 'abort').then(() => { throw new Error('Electron quit timed out.'); })]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}

async function verifyBackup(app, page, parent, bytes) {
  // Join the initial Pi catalogue request before taking the exclusive backup lock.
  await request(page,{type:'pi.models.list'});
  await chooseFolder(app, parent);
  const nav = page.getByRole('navigation', { name: 'Разделы приложения' });
  await nav.getByRole('button', { name: 'Настройки', exact: true }).click();
  const backup = page.getByRole('region', { name: 'Резервное копирование профиля', exact: true });
  await backup.getByRole('button', { name: 'Создать резервную копию', exact: true }).click();
  const status = backup.getByRole('status').filter({ hasText: 'Резервная копия сохранена.' });
  await status.or(backup.getByRole('alert')).waitFor();
  assert.equal(await status.count(), 1, (await backup.getByRole('alert').allTextContents()).join(' '));
  const bundle = await status.locator('code').textContent();
  assert.ok(bundle);
  assert.equal(await realpath(dirname(bundle)), await realpath(parent));
  const manifest = JSON.parse(await readFile(join(bundle, 'manifest.json'), 'utf8'));
  const filename = hash(bytes) + '.blob';
  assert.deepEqual(manifest.files.find(file => file.path.startsWith('artifacts/')), {
    path: 'artifacts/' + filename, sha256: hash(bytes), sizeBytes: bytes.length,
  });
  assert.deepEqual((await readdir(bundle)).sort(), ['artifacts', 'manifest.json', 'state.sqlite']);
  assert.deepEqual(await readdir(join(bundle, 'artifacts')), [filename]);
  assert.deepEqual(await readFile(join(bundle, 'artifacts', filename)), bytes);
}

async function main() {
  const temporary = await realpath(tmpdir());
  const fixture = await mkdtemp(join(temporary, 'pi-pa-desktop-artifacts-'));
  const project = join(fixture, 'Artifact Project');
  const profile = join(fixture, 'profile');
  const backups = join(fixture, 'backups');
  const exports = join(fixture, 'exports');
  const filename = 'report.txt';
  const file = join(project, filename);
  const before = textBytes('FIRST VERSION\r\n');
  const accepted = textBytes('OTHER VERSION\r\n');
  const latest = textBytes('LATER VERSION\r\n');
  const errors = [];
  let app;
  async function launch() {
    app = await _electron.launch({
      executablePath: require('electron'), args: [repo], cwd: repo,
      env: { ...process.env, PIPA_PROFILE_DIR: profile }, timeout: 20_000,
    });
    const page = await require('./russian-window.cjs')(app);
    page.setDefaultTimeout(12_000);
    page.on('pageerror', failure => errors.push(failure.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    return page;
  }
  try {
    await Promise.all([mkdir(project), mkdir(backups), mkdir(exports)]);
    await writeFile(file, before);
    const page = await launch();
    const { files, projectId } = await selectProject(app, page, project);
    await files.getByRole('button', { name: filename, exact: true }).click();
    const preview = files.getByRole('figure', { name: 'Предпросмотр файла', exact: true });
    await preview.getByRole('button', { name: 'Сохранить артефакт', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Сохранение артефакта', exact: true });
    await dialog.getByText(hash(before), { exact: true }).waitFor();
    assert.equal(await dialog.locator('pre').textContent(), 'FIRST VERSION\r\n');
    assert.equal((await request(page, { type: 'artifact.list', projectId })).artifacts.length, 0);
    await writeFile(file, accepted);
    await dialog.getByRole('button', { name: 'Подтвердить сохранение', exact: true }).click();
    await dialog.getByRole('alert').filter({ hasText: /Файл изменился после предпросмотра/ }).waitFor();
    assert.equal((await request(page, { type: 'artifact.list', projectId })).artifacts.length, 0);
    await dialog.getByRole('button', { name: 'Обновить предпросмотр', exact: true }).click();
    await dialog.getByText(hash(accepted), { exact: true }).waitFor();
    assert.equal(await dialog.locator('pre').textContent(), 'OTHER VERSION\r\n');
    await dialog.getByRole('button', { name: 'Подтвердить сохранение', exact: true }).click();
    await preview.getByRole('status').filter({ hasText: 'Артефакт сохранён.' }).waitFor();
    await writeFile(file, latest);
    const history = await openHistory(page, filename);
    await history.getByText(hash(accepted), { exact: true }).waitFor();
    assert.equal(await history.locator('pre').textContent(), 'OTHER VERSION\r\n');
    const items = (await request(page, { type: 'artifact.list', projectId })).artifacts;
    assert.equal(items.length, 1);
    const [artifact] = items;
    assert.equal(artifact.sha256, hash(accepted));
    await assert.rejects(request(page, { type: 'artifact.export.bytes', projectId, artifactId: artifact.id }));

    const action = history.getByRole('button', { name: 'Экспортировать артефакт', exact: true });
    await chooseSave(app, { canceled: true, filePath: '' });
    await action.click();
    await history.getByText('Экспорт отменён.', { exact: true }).waitFor();
    assert.deepEqual(await readdir(exports), []);

    const output = join(exports, filename);
    await chooseSave(app, { canceled: false, filePath: output });
    await action.click();
    await history.getByText('Артефакт экспортирован.', { exact: true }).waitFor();
    assert.equal(await app.evaluate(() => globalThis.pipaArtifactSaveOptions.defaultPath), filename);
    assert.deepEqual(await readFile(output), accepted);

    const existing = join(exports, 'existing.txt');
    await writeFile(existing, 'keep');
    await chooseSave(app, { canceled: false, filePath: existing });
    await action.click();
    await history.getByText('Файл с таким именем уже существует.', { exact: true }).waitFor();
    assert.equal(await readFile(existing, 'utf8'), 'keep');
    assert.deepEqual((await readdir(exports)).sort(), ['existing.txt', filename]);

    await closeApp(app);
    app = undefined;
    const reopened = await launch();
    assert.equal((await selectProject(app, reopened, project)).projectId, projectId);
    const reopenedHistory = await openHistory(reopened, filename);
    await reopenedHistory.getByText(hash(accepted), { exact: true }).waitFor();
    assert.equal(await reopenedHistory.locator('pre').textContent(), 'OTHER VERSION\r\n');
    assert.deepEqual((await request(reopened, { type: 'artifact.list', projectId })).artifacts, items);
    await verifyBackup(app, reopened, backups, accepted);
    assert.deepEqual(errors, []);
    console.log('Electron verified artifact confirmation, immutable preview, exact export bytes, refusal to overwrite, restart, and backup manifest.');
  } finally {
    try { if (app) await closeApp(app); }
    finally {
      const target = await realpath(fixture);
      assert.equal(dirname(target), temporary);
      assert.ok(basename(target).startsWith('pi-pa-desktop-artifacts-'));
      await rm(target, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
