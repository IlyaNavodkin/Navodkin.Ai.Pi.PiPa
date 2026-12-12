const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const launchDesktop = require('./distribution.cjs');
const { createPiFixture, fixtureModels } = require('../../spikes/pi/r04.cjs');

const repo = resolve(__dirname, '../..');
const chosenModel = `${fixtureModels.provider}/${fixtureModels.reasoningModel}`;
const checkpoint = { prompt: 'PIPA_BACKUP_CHECKPOINT', answer: 'PIPA_BACKUP_CHECKPOINT_ANSWER' };
const later = { prompt: 'PIPA_BACKUP_ONLY_IN_SOURCE', answer: 'PIPA_BACKUP_SOURCE_ANSWER' };
const continued = { prompt: 'PIPA_BACKUP_RESTORED_CONTINUATION', answer: 'PIPA_BACKUP_RESTORED_ANSWER' };
const authCanary = 'PIPA_BACKUP_PRIVATE_AUTH_CANARY';
const cookieCanary = 'PIPA_BACKUP_PRIVATE_BROWSER_COOKIE_CANARY';
const cookieName = 'pipaBackupFixture';
const cookieOrigin = 'http://127.0.0.1/';

function request(page, command) {
  return page.evaluate(input => window.piPa.request(input), command);
}

async function openSettings(page) {
  const nav = page.getByRole('navigation', { name: 'Разделы приложения' });
  await nav.getByRole('button', { name: 'Настройки', exact: true }).click();
  await page.getByRole('heading', { name: 'Настройки', exact: true }).waitFor();
}

async function openChat(page) {
  const back=page.getByRole('button',{name:'Выйти из настроек',exact:true})
  if(await back.isVisible())await back.click()
  await page.getByRole('button', { name: checkpoint.prompt, exact: true }).click();
  await page.getByRole('heading', { name: checkpoint.prompt, exact: true }).waitFor();
}

function diagnostics(page) {
  return page.getByRole('region', { name: 'Диагностика рабочего пространства', exact: true });
}

async function count(page, group, label, expected) {
  const section = diagnostics(page).getByRole('region', { name: group, exact: true });
  const row = section.locator('dl > div').filter({ has: page.getByText(label, { exact: true }) });
  await row.locator('dd').and(page.getByText(String(expected), { exact: true })).waitFor();
}

function backupPanel(page) {
  return page.getByRole('region', { name: 'Резервное копирование профиля', exact: true });
}

async function setModel(page) {
  await page.getByRole('button', { name: 'Модель и рассуждение', exact: true }).click();
  const form = page.getByRole('form', { name: 'Настройки модели чата', exact: true });
  await form.locator('[data-model-id='+JSON.stringify(chosenModel)+']').click();
  const depth = form.getByRole('slider', { name: 'Глубина рассуждения чата' });
  await depth.press('Home');
  for(let step=0;step<3;step++) await depth.press('ArrowRight');
  assert.equal(await depth.getAttribute('data-level'),'low');
  await form.getByRole('button', { name: 'Сохранить настройки чата', exact: true }).click();
  await form.getByText('Ожидает применения перед следующим запросом Pi.', { exact: true }).waitFor();
}

async function submit(page, text) {
  await page.getByRole('textbox', { name: 'Сообщение для Pi', exact: true }).fill(text);
  await page.getByRole('button', { name: 'Отправить', exact: true }).click();
}

function verifyWire(call, history, next) {
  const expected = history.flatMap(turn => [
    { role: 'user', text: turn.prompt }, { role: 'assistant', text: turn.answer },
  ]);
  expected.push({ role: 'user', text: next.prompt });
  assert.deepEqual(call.context.filter(message => message.role !== 'system'), expected);
  assert.equal(call.model, fixtureModels.reasoningModel);
  assert.equal(call.reasoningEffort, 'low');
}

async function verifyHistory(page, expected) {
  const list = page.getByRole('list', { name: 'История чата', exact: true });
  for (const turn of expected) {
    const user = page.getByText(turn.prompt, { exact: true }).and(page.locator('.message-user .message-body'));
    const row = list.locator('.turn[data-status=succeeded]').filter({ has: user });
    await row.waitFor();
    assert.equal(await row.locator('.message-agent .message-body').textContent(), turn.answer);
  }
  assert.deepEqual(await list.locator('.turn .message-user .message-body').allTextContents(), expected.map(turn => turn.prompt));
}

async function pickPaths(app, choices) {
  await app.evaluate(({ dialog }, directories) => {
    dialog.showOpenDialog = async (_window, options) => {
      const selected = directories[options.title];
      if (!selected) throw new Error('Unexpected profile directory dialog.');
      return { canceled: false, filePaths: [selected] };
    };
  }, choices);
}

async function seedPrivateCanaries(app, profile, projectId) {
  await writeFile(join(profile, 'auth.json'), JSON.stringify({ fixture: authCanary }), { flag: 'wx' });
  const cookiePresent = await app.evaluate(async ({ session }, fixture) => {
    const browser = session.fromPartition(`persist:pipa-browser-${fixture.projectId}`);
    await browser.cookies.set({
      url: fixture.url, name: fixture.name, value: fixture.value, expirationDate: Date.now() / 1000 + 86_400,
    });
    await browser.cookies.flushStore();
    return (await browser.cookies.get({ url: fixture.url, name: fixture.name })).some(cookie => cookie.value === fixture.value);
  }, { projectId, name: cookieName, url: cookieOrigin, value: cookieCanary });
  assert.equal(cookiePresent, true);
}

async function verifyBundle(path, conversationId) {
  assert.deepEqual((await readdir(path)).sort(), ['manifest.json', 'sessions', 'state.sqlite']);
  const sessions = join(path, 'sessions');
  assert.deepEqual(await readdir(sessions), [conversationId]);
  const [filename, ...unexpected] = await readdir(join(sessions, conversationId));
  assert.ok(filename?.endsWith('.jsonl'));
  assert.deepEqual(unexpected, []);
  const transcript = `sessions/${conversationId}/${filename}`;
  const rawManifest = await readFile(join(path, 'manifest.json'), 'utf8');
  const manifest = JSON.parse(rawManifest);
  assert.equal(manifest.format, 'pi-pa.profile-backup');
  assert.equal(manifest.version, 1);
  assert.ok(Number.isFinite(Date.parse(manifest.createdAt)));
  assert.deepEqual(manifest.files.map(file => file.path).sort(), [transcript, 'state.sqlite']);
  assert.equal(rawManifest.includes(authCanary) || rawManifest.includes(cookieCanary), false);
  for (const entry of manifest.files) {
    const payload = await readFile(join(path, ...entry.path.split('/')));
    assert.equal(payload.length, entry.sizeBytes);
    assert.equal(createHash('sha256').update(payload).digest('hex'), entry.sha256);
    assert.equal(payload.includes(authCanary) || payload.includes(cookieCanary), false);
  }
  return transcript;
}

async function restore(app, page, bundle, destination) {
  await pickPaths(app, {
    'Открыть папку резервной копии pi-pa': bundle,
    'Папка для нового профиля': destination,
  });
  await backupPanel(page).getByRole('button', { name: 'Восстановить в новый профиль', exact: true }).click();
}

async function resultPath(page, status, parent) {
  const panel = backupPanel(page);
  const result = panel.getByRole('status').filter({ has: page.getByText(status, { exact: true }) });
  await result.or(panel.getByRole('alert')).waitFor();
  assert.equal(await result.count(), 1, (await panel.getByRole('alert').allTextContents()).join(' '));
  const path = await result.locator('code').textContent();
  assert.ok(path);
  assert.equal(await realpath(dirname(path)), await realpath(parent));
  return path;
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
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, 'pi-pa-desktop-profile-backup-'));
  const source = join(root, 'profile');
  const project = join(root, 'project');
  const backupParent = join(root, 'backups');
  const restoreParent = join(root, 'restored');
  let fixture;
  let app;
  async function launch(profile, args = []) {
    app = await launchDesktop(repo, { ...fixture.environment, PIPA_PROFILE_DIR: profile }, args);
    const page = await require('./workflow-window.cjs')(app);
    page.setDefaultTimeout(12_000);
    return page;
  }

  try {
    fixture = await createPiFixture(root);
    await Promise.all([mkdir(project), mkdir(backupParent), mkdir(restoreParent)]);
    const page = await launch(source);
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, project);
    await page.getByRole('button', { name: 'Открыть папку' }).click();
    await page.getByRole('button', { name: 'Новый чат', exact: true }).click();
    await page.getByRole('heading', { name: 'Чат 1', exact: true }).waitFor();
    await setModel(page);
    await submit(page, checkpoint.prompt);
    const first = await fixture.waitFor(1);
    verifyWire(first, [], checkpoint);
    await openSettings(page);
    await count(page, 'Профиль', 'Проекты', 1);
    await count(page, 'Профиль', 'Чаты и чаты шагов', 1);
    await count(page, 'Сессии Pi', 'Активные', 1);
    await count(page, 'Сессии Pi', 'В простое', 0);
    await count(page, 'Ходы чата', 'Выполняются', 1);
    await count(page, 'Запуски схем', 'Выполняются', 0);
    await pickPaths(app, { 'Папка для резервной копии': backupParent });
    await backupPanel(page).getByRole('button', { name: 'Создать резервную копию', exact: true }).click();
    await backupPanel(page).getByRole('alert').and(page.getByText(
      'Дождитесь завершения активных ходов и шагов схемы перед резервным копированием.', { exact: true },
    )).waitFor();
    assert.deepEqual(await readdir(backupParent), []);
    first.reply(checkpoint.answer);
    await diagnostics(page).getByRole('button', { name: 'Обновить диагностику', exact: true }).click();
    await count(page, 'Сессии Pi', 'Активные', 0);
    await count(page, 'Сессии Pi', 'В простое', 1);
    await count(page, 'Ходы чата', 'Выполняются', 0);

    await openChat(page);
    await verifyHistory(page, [checkpoint]);
    const atBackup = await request(page, { type: 'snapshot' });
    assert.equal(atBackup.conversations.length, 1);
    const [chat] = atBackup.conversations;
    assert.equal(chat.appliedConfig?.model, chosenModel);
    assert.equal(chat.appliedConfig?.thinking, 'low');
    await seedPrivateCanaries(app, source, chat.projectId);
    await openSettings(page);
    await backupPanel(page).getByRole('button', { name: 'Создать резервную копию', exact: true }).click();
    const bundle = await resultPath(page, 'Резервная копия сохранена.', backupParent);
    const transcript = await verifyBundle(bundle, chat.id);
    assert.equal(fixture.count, 1, 'Backing up a profile must not call the model.');

    await openChat(page);
    await submit(page, later.prompt);
    const sourceChanged = await fixture.waitFor(2);
    verifyWire(sourceChanged, [checkpoint], later);
    sourceChanged.reply(later.answer);
    await verifyHistory(page, [checkpoint, later]);

    const tampered = join(root, 'tampered-backup');
    await cp(bundle, tampered, { recursive: true, errorOnExist: true });
    const changedPath = join(tampered, ...transcript.split('/'));
    const bytes = await readFile(changedPath);
    bytes[0] ^= 1;
    await writeFile(changedPath, bytes);
    await openSettings(page);
    await restore(app, page, tampered, restoreParent);
    await backupPanel(page).getByRole('alert').and(page.getByText(
      'Резервная копия повреждена или имеет неподдерживаемый формат.', { exact: true },
    )).waitFor();
    assert.deepEqual(await readdir(restoreParent), []);

    await restore(app, page, bundle, restoreParent);
    const restored = await resultPath(page, 'Профиль восстановлен в новой папке.', restoreParent);
    assert.notEqual(await realpath(restored), await realpath(source));
    const restoredEntries = await readdir(restored);
    assert.equal(restoredEntries.includes('auth.json') || restoredEntries.includes('Partitions'), false);
    await backupPanel(page).getByRole('button', { name: 'Открыть восстановленный профиль', exact: true }).waitFor();
    const stillSource = await request(page, { type: 'snapshot', conversationId: chat.id });
    assert.deepEqual(stillSource.turns.map(turn => [turn.message, turn.text]), [
      [checkpoint.prompt, checkpoint.answer], [later.prompt, later.answer],
    ]);
    const capturedArgs = join(root, 'relaunch-args.json');
    await app.evaluate(({ app }, output) => {
      const { writeFileSync } = process.mainModule.require('node:fs');
      app.relaunch = ({ args }) => { writeFileSync(output, JSON.stringify(args), { flag: 'wx' }); };
    }, capturedArgs);
    const quit = once(app.process(), 'exit', { signal: AbortSignal.timeout(20_000) });
    void quit.catch(() => {});
    await Promise.race([backupPanel(page).getByRole('button', { name: 'Открыть восстановленный профиль', exact: true }).click()
      .catch(error => { if (!page.isClosed()) throw error; }), quit]);
    assert.deepEqual(await quit, [0, null]);
    app = undefined;

    const args = JSON.parse(await readFile(capturedArgs, 'utf8'));
    const flag = args.indexOf('--pipa-restored-profile');
    assert.ok(flag >= 0);
    assert.equal(args.filter(arg => arg === '--pipa-restored-profile').length, 1);
    assert.equal(await realpath(args[flag + 1]), await realpath(restored));
    const reopened = await launch(source, args.slice(flag, flag + 2));
    await openChat(reopened);
    await verifyHistory(reopened, [checkpoint]);
    const recreated = await request(reopened, { type: 'snapshot' });
    assert.deepEqual(recreated.projects, atBackup.projects);
    assert.deepEqual(recreated.conversations, atBackup.conversations);
    assert.deepEqual(recreated.turns, atBackup.turns);
    const restoredCookies = await app.evaluate(async ({ session }, fixture) => {
      const browser = session.fromPartition(`persist:pipa-browser-${fixture.projectId}`);
      return (await browser.cookies.get({ url: fixture.url, name: fixture.name })).length;
    }, { projectId: chat.projectId, url: cookieOrigin, name: cookieName });
    assert.equal(restoredCookies, 0);
    assert.equal(fixture.count, 2, 'Restoring the profile must not call the model.');
    await submit(reopened, continued.prompt);
    const fromBackup = await fixture.waitFor(3);
    verifyWire(fromBackup, [checkpoint], continued);
    fromBackup.reply(continued.answer);
    await verifyHistory(reopened, [checkpoint, continued]);
    console.log('Electron verified live diagnostics, a hash-checked profile backup, isolated restore, and the original Pi checkpoint.');
  } finally {
    try { await closeApp(app); }
    finally {
      await fixture?.close();
      const target = await realpath(root);
      if (dirname(target) === base && basename(target).startsWith('pi-pa-desktop-profile-backup-')) {
        await rm(target, { force: true, recursive: true, maxRetries: 3 });
      }
    }
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
