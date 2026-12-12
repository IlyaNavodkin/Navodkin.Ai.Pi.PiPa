const assert = require('node:assert/strict');
const { mkdir, mkdtemp, readdir, rm } = require('node:fs/promises');
const { once } = require('node:events');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { _electron: electron } = require('playwright-core');
const { exerciseWorkspace, verifySavedWorkspace } = require('./workspace.cjs');
const { exerciseAgents, verifySavedAgents } = require('./agents.cjs');
const { exerciseBrowser } = require('./browser.cjs');

const repo = resolve(__dirname, '../..');
const live = process.argv.includes('--live');
const workspace = process.argv.includes('--workspace');
const agents = process.argv.includes('--agents');
const browser = process.argv.includes('--browser');
const providerMarker = 'PIPA_DESKTOP_OK';

async function theme(page, name, scheme) {
  const button = page.getByRole('group', { name: 'Тема оформления' }).getByRole('button', { name });
  await button.focus();
  await button.press('Enter');
  await page.locator(`html[data-mantine-color-scheme="${scheme}"]`).waitFor();
  assert.equal(await button.getAttribute('aria-pressed'), 'true');
  assert.equal(await button.evaluate(element => {
    const style = getComputedStyle(element);
    return element.matches(':focus-visible') && style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0;
  }), true, `${scheme} should have a visible keyboard focus outline`);
  return page.locator('body').evaluate(body => getComputedStyle(body).backgroundColor);
}

async function main() {
  const fixture = await mkdtemp(join(tmpdir(), 'pi-pa-desktop-smoke-'));
  const project = join(fixture, 'desktop-project');
  const profile = join(fixture, 'desktop-profile');
  let app;
  const rendererErrors = [];

  async function launch() {
    app = await electron.launch({
      executablePath: require('electron'),
      args: [repo],
      cwd: repo,
      env: { ...process.env, PIPA_PROFILE_DIR: profile },
      timeout: 20_000,
    });
    const page = await app.firstWindow();
    if (workspace) await app.evaluate(({ BrowserWindow, screen }) => {
      const { width, height } = screen.getPrimaryDisplay().workAreaSize;
      BrowserWindow.getAllWindows()[0].setSize(Math.min(width, 1520), Math.min(height, 960));
    });
    page.setDefaultTimeout(10_000);
    page.on('pageerror', error => rendererErrors.push(error.message));
    page.on('console', message => {
      if (message.type() === 'error') rendererErrors.push(message.text());
    });
    await (workspace
      ? page.getByRole('group', { name: 'Боковые панели' })
      : page.getByRole('button', { name: 'Открыть папку' })).waitFor({ timeout: 10_000 });
    return page;
  }

  async function close() {
    const current = app;
    app = undefined;
    if (!current) return;
    const child = current.process();
    const signal = AbortSignal.timeout(20_000);
    try {
      await Promise.race([
        current.close(),
        once(signal, 'abort').then(() => { throw new Error('Electron quit timed out.'); }),
      ]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
  }

  try {
    await mkdir(project);
    const page = await launch();
    if (workspace) await exerciseWorkspace(page, () => theme(page, 'Тёмная', 'dark'));
    // Keep the native chooser integration while supplying a deterministic test selection.
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, project);
    await page.getByRole('button', { name: 'Открыть папку' }).click();
    await page.getByRole('button', { name: 'Новый чат' }).click();
    await page.getByRole('button', { name: 'Чат 1', exact: true }).waitFor();
    const light = await theme(page, 'Светлая', 'light');
    const dark = await theme(page, 'Тёмная', 'dark');
    assert.notEqual(light, dark, 'switching theme should change the surface color');
    console.log('Created a chat and verified both themes in the running window.');

    if (browser) await exerciseBrowser(app, page, live);
    else if (agents) await exerciseAgents(page, live);
    else if (live) {
      await page.getByRole('textbox', { name: 'Сообщение для Pi' }).fill(`Reply with only ${providerMarker}. Do not use tools.`);
      await page.getByRole('button', { name: 'Отправить' }).click();
      const history = page.getByRole('list', { name: 'История чата' });
      const terminal = history.locator('[data-status=succeeded], [data-status=failed], [data-status=interrupted]');
      await terminal.waitFor({ timeout: 90_000 });
      assert.equal(await terminal.getAttribute('data-status'), 'succeeded');
      assert.ok((await terminal.locator('.message-agent .message-body').textContent()).includes(providerMarker));
      console.log('Verified the real Pi response in the running window.');
    }

    let savedLayout;
    if (workspace) {
      await page.getByRole('button', { name: 'Свернуть панель «Контекст»' }).press('Enter');
      await page.getByRole('button', { name: 'Свернуть панель «Навигация»' }).press('Enter');
      await page.waitForFunction(() => {
        const layout = JSON.parse(localStorage.getItem('pipa.ui.layout.v1'));
        return layout.hidden.navigation && layout.hidden.context;
      });
      savedLayout = await page.evaluate(() => JSON.parse(localStorage.getItem('pipa.ui.layout.v1')));
    }
    await close();
    const reopened = await launch();
    if (workspace) await verifySavedWorkspace(reopened, savedLayout);
    await reopened.getByRole('button', { name: 'Чат 1', exact: true }).click();
    await reopened.locator('html[data-mantine-color-scheme="dark"]').waitFor();
    if (agents) await verifySavedAgents(reopened, live);
    else if (live && !browser) {
      const response = reopened.getByRole('list', { name: 'История чата' }).locator('[data-status=succeeded] .message-agent .message-body');
      await response.waitFor();
      assert.ok((await response.textContent()).includes(providerMarker));
      assert.deepEqual(await readdir(project), []);
    }
    assert.deepEqual(rendererErrors, []);
    console.log(`Desktop smoke passed with two themes, keyboard focus and profile restore${live ? ', including the real Pi response' : ''}.`);
  } finally {
    await close();
    await rm(fixture, { recursive: true, force: true, maxRetries: 3 });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
