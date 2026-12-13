const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdir, mkdtemp, realpath, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const { _electron } = require('playwright-core');
const { createPiFixture } = require('../../spikes/pi/r04.cjs');

const repo = resolve(__dirname, '../..');
const buildRoot = process.env.PIPA_DESKTOP_TEST_DIST ? resolve(process.env.PIPA_DESKTOP_TEST_DIST) : join(repo, 'dist');
const entry = process.env.PIPA_DESKTOP_TEST_DIST ? join(buildRoot, 'apps/desktop/main/index.js') : repo;
const prefix = 'pi-pa-desktop-renderer-reload-';
const message = 'PIPA_RENDERER_RELOAD_PROMPT';
const before = 'Начало потока. ';
const during = 'Фрагмент после перезагрузки. ';
const after = 'Финальный фрагмент.';

function snapshot(page) {
  return page.evaluate(() => window.piPa.request({ type: 'snapshot' }));
}

function turnIn(state) {
  const rows = state.turns.filter(item => item.message === message);
  assert.equal(rows.length, 1);
  return rows[0];
}

function turnLocator(page, status) {
  const user = page.getByText(message, { exact: true }).and(page.locator('.message-user .message-body'));
  return page.getByRole('list', { name: 'История чата', exact: true })
    .locator('.turn[data-status="' + status + '"]').filter({ has: user });
}

async function assertText(page, status, expected) {
  const turn = turnLocator(page, status);
  await turn.waitFor();
  const body = turn.locator('.message-agent .message-body');
  await body.filter({ hasText: expected.trim() }).waitFor();
  assert.equal(await body.textContent(), expected);
  assert.equal(await page.getByRole('list', { name: 'История чата', exact: true }).locator('.turn').count(), 1);
}

async function gateSnapshot(app) {
  await app.evaluate((_, coreClientPath) => {
    const localRequire = process.getBuiltinModule('node:module').createRequire(coreClientPath);
    const { CoreClient } = localRequire(coreClientPath);
    const request = CoreClient.prototype.request;
    const captured = Promise.withResolvers();
    const release = Promise.withResolvers();
    let client;
    let wrongClient = false;
    CoreClient.prototype.request = async function (command) {
      if (client && client !== this) wrongClient = true;
      const hold = !client && command.type === 'snapshot' && command.conversationId === undefined;
      if (hold) client = this;
      const result = await request.call(this, command);
      if (!hold) return result;
      captured.resolve(result);
      await release.promise;
      return result;
    };
    globalThis.pipaReloadFixture = {
      captured: captured.promise,
      release: release.resolve,
      sameCore: () => Boolean(client) && !wrongClient,
      remove() {
        release.resolve();
        CoreClient.prototype.request = request;
        delete globalThis.pipaReloadFixture;
      },
    };
  }, join(buildRoot, 'apps/desktop/main/core-client.js'));
}

async function capturedSnapshot(app) {
  return app.evaluate(async () => {
    let timer;
    try {
      return await Promise.race([
        globalThis.pipaReloadFixture.captured,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Reload did not request the held Core snapshot.')), 8000);
        }),
      ]);
    } finally { clearTimeout(timer); }
  });
}

async function closeApp(app) {
  const child = app.process();
  const signal = AbortSignal.timeout(20_000);
  try {
    await Promise.race([app.close(), once(signal, 'abort').then(() => { throw new Error('Electron quit timed out.'); })]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}

async function main() {
  const tmp = await realpath(tmpdir());
  const fixtureRoot = await mkdtemp(join(tmp, prefix));
  const project = join(fixtureRoot, 'project');
  const profile = join(fixtureRoot, 'profile');
  let app;
  let fixture;
  try {
    await mkdir(project);
    fixture = await createPiFixture(fixtureRoot);
    app = await _electron.launch({
      executablePath: require('electron'), args: [entry], cwd: repo,
      env: { ...fixture.environment, PIPA_PROFILE_DIR: profile }, timeout: 20_000,
    });
    const page = await require('./russian-window.cjs')(app);
    page.setDefaultTimeout(12_000);
    const errors = [];
    page.on('pageerror', failure => errors.push(failure.message));
    page.on('console', entry => { if (entry.type() === 'error') errors.push(entry.text()); });
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, project);
    await page.getByRole('button', { name: 'Открыть папку', exact: true }).click();
    await page.getByRole('button', { name: 'Новый чат', exact: true }).click();
    await page.getByRole('heading', { name: 'Чат 1', exact: true }).waitFor();
    await page.getByRole('textbox', { name: 'Сообщение для Pi', exact: true }).fill(message);
    await page.getByRole('button', { name: 'Отправить', exact: true }).click();
    const activeProvider = await fixture.waitFor(1);
    assert.deepEqual(activeProvider.users, [message]);
    activeProvider.delta(before);
    await assertText(page, 'running', before);
    const original = turnIn(await snapshot(page));
    assert.equal(original.text, before);
    assert.equal(original.status, 'running');
    const originalPid = await app.evaluate(() => process.pid);

    await gateSnapshot(app);
    await page.reload({ waitUntil: 'domcontentloaded' });
    const held = await capturedSnapshot(app);
    assert.deepEqual(turnIn(held), original);
    await page.evaluate(id => {
      window.pipaReloadFixtureEvents = [];
      window.piPa.onEvent(event => {
        if (event.turn.id === id) window.pipaReloadFixtureEvents.push(event);
      });
    }, original.id);

    activeProvider.delta(during);
    const later = await page.waitForFunction(expected => window.pipaReloadFixtureEvents?.find(
      event => event.turn.text === expected && event.turn.status === 'running',
    ), before + during);
    const event = await later.jsonValue();
    await later.dispose();
    assert.ok(event.seq > held.watermark);
    assert.equal(event.turn.id, original.id);

    await app.evaluate(() => { globalThis.pipaReloadFixture.release(); });
    await page.getByRole('heading', { name: message, exact: true }).waitFor();
    await assertText(page, 'running', before + during);
    activeProvider.reply(after);
    await assertText(page, 'succeeded', before + during + after);
    const final = turnIn(await snapshot(page));
    assert.equal(final.id, original.id);
    assert.equal(final.conversationId, original.conversationId);
    assert.equal(final.status, 'succeeded');
    assert.equal(final.text, before + during + after);
    assert.equal(fixture.count, 1);
    assert.equal(await app.evaluate(() => process.pid), originalPid);
    assert.equal(await app.evaluate(() => globalThis.pipaReloadFixture.sameCore()), true);
    assert.deepEqual(errors, []);
    console.log('Electron rehydrated one Pi turn after renderer reload and kept the newer delta, exact final text and original Core.');
  } finally {
    try {
      if (app) {
        await app.evaluate(() => globalThis.pipaReloadFixture?.remove()).catch(() => undefined);
        await closeApp(app);
      }
    } finally {
      await fixture?.close();
      const target = await realpath(fixtureRoot);
      assert.equal(dirname(target), tmp);
      assert.ok(basename(target).startsWith(prefix));
      await rm(target, { force: true, recursive: true, maxRetries: 3 });
    }
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
