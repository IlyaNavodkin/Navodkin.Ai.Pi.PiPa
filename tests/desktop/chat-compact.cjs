const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdir, mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const { _electron: electron } = require('playwright-core');
const { createPiFixture } = require('../../spikes/pi/r04.cjs');
const { compaction, oldMarker, oldText, recentText, summaryText, nextText, verifyProjectedContext } = require('../../spikes/pi/compact.cjs');

const repo = resolve(__dirname, '../..');

function history(page) {
  return page.getByRole('list', { name: 'История чата' });
}

function completedPrompt(page, text) {
  const prompt = page.getByText(text, { exact: true }).and(page.locator('.message-user .message-body'));
  return history(page).locator('.turn[data-status="succeeded"]').filter({ has: prompt });
}

async function prompt(page, fixture, index, text, answer, inspect) {
  await page.getByRole('textbox', { name: 'Сообщение для Pi' }).fill(text);
  await page.getByRole('button', { name: 'Отправить', exact: true }).click();
  const call = await fixture.waitFor(index);
  assert.equal(call.users.at(-1), text);
  inspect?.(call);
  call.reply(answer);
  const row = completedPrompt(page, text);
  await row.waitFor();
  assert.equal(await row.locator('.message-agent .message-body').textContent(), answer);
}

async function openConfirmation(page) {
  const menu=page.locator('.pipa-usage-menu');
  if(await menu.getAttribute('open')===null)await menu.locator('summary').click();
  await page.getByRole('button', { name: 'Сжать контекст', exact: true }).click();
  const confirmation = page.getByRole('region', { name: 'Подтверждение сжатия контекста' });
  await confirmation.waitFor();
  return confirmation;
}

async function verifyHistory(page) {
  await completedPrompt(page, oldText).waitFor();
  await completedPrompt(page, recentText).waitFor();
  const operations = history(page).locator('.turn[data-operation="compact"]');
  await operations.getByText('Контекст сжат', { exact: true }).waitFor();
  await operations.getByText('Сжимать нечего', { exact: true }).waitFor();
  await operations.getByText('Остановлено', { exact: true }).waitFor();
  assert.equal(await operations.count(), 3);
  assert.equal(await operations.locator('.message-user, .message-agent').count(), 0);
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
  const base = resolve(tmpdir());
  const root = await mkdtemp(join(base, 'pi-pa-desktop-compact-'));
  const profile = join(root, 'profile');
  const project = join(root, 'project');
  let fixture;
  let app;
  async function launch() {
    app = await electron.launch({
      executablePath: require('electron'), args: [repo], cwd: repo,
      env: { ...fixture.environment, PIPA_PROFILE_DIR: profile }, timeout: 20_000,
    });
    const page = await require('./russian-window.cjs')(app);
    page.setDefaultTimeout(12_000);
    return page;
  }

  try {
    fixture = await createPiFixture(root, { compaction });
    await mkdir(project);
    const page = await launch();
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, project);
    await page.getByRole('button', { name: 'Открыть папку' }).click();
    await page.getByRole('button', { name: 'Новый чат' }).click();
    await page.getByRole('heading', { name: 'Чат 1', exact: true }).waitFor();
    await page.locator('.pipa-usage-menu > summary').click();
    assert.equal(await page.getByRole('button', { name: 'Сжать контекст', exact: true }).isDisabled(), true);
    await prompt(page, fixture, 1, oldText, 'PIPA_COMPACT_OLD_REPLY');
    await prompt(page, fixture, 2, recentText, 'PIPA_COMPACT_RECENT_REPLY');

    const cancelled = await openConfirmation(page);
    await cancelled.getByRole('button', { name: 'Отмена', exact: true }).click();
    await cancelled.waitFor({ state: 'hidden' });
    assert.equal(await history(page).locator('[data-operation="compact"]').count(), 0);
    assert.equal(fixture.count, 2);

    const stopping = await openConfirmation(page);
    await stopping.getByRole('button', { name: 'Сжать контекст сейчас', exact: true }).click();
    await fixture.waitFor(3);
    await page.locator('.pp-activity-strip').getByText('Pi сжимает контекст…',{exact:true}).waitFor();
    await page.getByRole('button',{name:'Остановить',exact:true}).click();
    await history(page).locator('[data-operation="compact"][data-status="cancelled"]').getByText('Остановлено',{exact:true}).waitFor();

    const confirmation = await openConfirmation(page);
    await confirmation.getByRole('button', { name: 'Сжать контекст сейчас', exact: true }).click();
    const summary = await fixture.waitFor(4);
    assert.ok(summary.context.some(({ text }) => text.includes(oldMarker)));
    summary.reply(summaryText);
    await history(page).locator('[data-operation="compact"][data-status="succeeded"]').getByText('Контекст сжат', { exact: true }).waitFor();

    const redundant = await openConfirmation(page);
    await redundant.getByRole('button', { name: 'Сжать контекст сейчас', exact: true }).click();
    await verifyHistory(page);
    assert.equal(fixture.count, 4, 'A repeated compact on the existing boundary must not ask the model again.');

    await closeApp(app);
    app = undefined;
    const reopened = await launch();
    await reopened.getByRole('button', { name: oldText.slice(0,59).trimEnd()+'…', exact: true }).click();
    await verifyHistory(reopened);
    assert.equal(fixture.count, 4);
    await prompt(reopened, fixture, 5, nextText, 'PIPA_COMPACT_NEXT_REPLY', verifyProjectedContext);
    assert.equal(fixture.count, 5);
    console.log('Electron stopped a manual compaction, confirmed and recorded the next compaction, preserved history on restart, and sent Pi’s compacted context on the next prompt.');
  } finally {
    try { await closeApp(app); }
    finally {
      await fixture?.close();
      if (dirname(root) === base && basename(root).startsWith('pi-pa-desktop-compact-')) {
        await rm(root, { force: true, recursive: true, maxRetries: 3 });
      }
    }
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
