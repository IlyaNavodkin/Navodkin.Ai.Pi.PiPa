const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { mkdir, mkdtemp, readFile, realpath, rm, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const { promisify } = require('node:util');
const { _electron } = require('playwright-core');

const repo = resolve(__dirname, '../..');
const buildRoot = process.env.PIPA_DESKTOP_TEST_DIST ? resolve(process.env.PIPA_DESKTOP_TEST_DIST) : join(repo, 'dist');
const entry = process.env.PIPA_DESKTOP_TEST_DIST ? join(buildRoot, 'apps/desktop/main/index.js') : repo;
const executeGit = promisify(execFile);
const filename = 'отчёт.txt';
const staged = 'СТРОКА В ИНДЕКСЕ';
const working = 'СТРОКА В РАБОЧЕЙ КОПИИ';
const pageTitle = 'Локальная страница';
const buttonName = 'Контрольная кнопка';
const agentName = 'Локальный проверяющий';

function request(page, command) {
  return page.evaluate(input => window.piPa.request(input), command);
}

async function seedRepo(project) {
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_'))),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  };
  const git = (...args) => executeGit('git', [
    '-c', 'user.name=Locale fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.autocrlf=false', ...args,
  ], { cwd: project, env });
  await git('init', '--quiet');
  await writeFile(join(project, filename), staged + '\n');
  await git('add', '--', filename);
  await git('commit', '--quiet', '-m', 'Initial fixture');
  await writeFile(join(project, filename), working + '\n');
}

async function seedAgent(page) {
  const id = randomUUID();
  await request(page, { type: 'agent.save', id, expectedVersion: 0, settings: {
    name: agentName, description: '', avatar: 'grid', avatarTone: 'iris', model: 'default', thinking: 'default',
    instructions: 'Fixture permissions.', piTools: ['read', 'browser', 'browser_input'], mcpTools: [],
  } });
  const published = await request(page, { type: 'agent.publish', id, expectedVersion: 1 });
  assert.ok(published.revisions[0].id);
  await page.reload();
  return published.revisions[0].id;
}

async function openPanel(page, name) {
  const toggle = page.getByRole('group', { name: 'Side panels' }).getByRole('button', { name, exact: true });
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click();
}

async function scopeRuntime(app, project) {
  await app.evaluate(({ BrowserWindow, dialog, screen }, fixture) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [fixture.project] });
    const window = BrowserWindow.getAllWindows()[0];
    const { width, height } = screen.getPrimaryDisplay().workAreaSize;
    window.setSize(Math.min(width, 1520), Math.min(height, 960));
    const localRequire = process.getBuiltinModule('node:module').createRequire(fixture.runtime);
    const { BrowserRuntime } = localRequire(fixture.runtime);
    const handle = BrowserRuntime.prototype.handle;
    BrowserRuntime.prototype.handle = function (command) {
      const state = handle.call(this, command);
      if (command.type === 'layout' && command.canControl && command.bounds && command.conversationId) {
        globalThis.pipaLocaleRuntime = { runtime: this, projectId: command.projectId, conversationId: command.conversationId };
      }
      return state;
    };
  }, { project, runtime: join(buildRoot, 'apps/desktop/main/browser-runtime.js') });
}

async function applySampleInput(app) {
  return app.evaluate(async (_, fixture) => {
    const assert = process.getBuiltinModule('node:assert/strict');
    const { randomUUID } = process.getBuiltinModule('node:crypto');
    const { runtime, projectId, conversationId } = globalThis.pipaLocaleRuntime;
    assert.ok(runtime);
    const scope = { projectId, conversationId };
    const active = await runtime.observe({ ...scope, type: 'tabs' });
    const snapshot = await runtime.observe({ ...scope, type: 'snapshot', target: {tabId:active.tabId, documentId:active.documentId} });
    assert.equal(snapshot.kind, 'snapshot');
    const { tabId, documentId, snapshotId } = snapshot;
    const ref = snapshot.items.find(item => item.name === fixture)?.ref;
    assert.ok(tabId && documentId && snapshotId && ref);
    return runtime.input({
      ...scope, type: 'input', target: { tabId, documentId, snapshotId, ref },
      operation: { kind: 'click' }, actionId: randomUUID(),
    }, async () => true);
  }, buttonName);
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

async function main() {
  const tmp = await realpath(tmpdir());
  const fixture = await mkdtemp(join(tmp, 'pi-pa-desktop-project-locale-'));
  const project = join(fixture, 'Локальный проект');
  const profile = join(fixture, 'profile');
  const pi = join(fixture, 'pi');
  const fixtureServer = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end('<!doctype html><meta charset="utf-8"><title>' + pageTitle + '</title><button id="sample" onclick="this.dataset.clicked=1">' +
      buttonName + '</button>');
  });
  let app;
  try {
    await Promise.all([mkdir(project), mkdir(pi)]);
    await seedRepo(project);
    fixtureServer.listen(0, '127.0.0.1');
    await once(fixtureServer, 'listening');
    const url = 'http://127.0.0.1:' + fixtureServer.address().port + '/fixture';
    app = await _electron.launch({
      executablePath: require('electron'), args: [entry], cwd: repo,
      env: { ...process.env, PIPA_PROFILE_DIR: profile, PI_CODING_AGENT_DIR: pi, PI_OFFLINE: '1' }, timeout: 20_000,
    });
    const page = await app.firstWindow();
    page.setDefaultTimeout(12_000);
    const errors = [];
    page.on('pageerror', failure => errors.push(failure.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    const revision = await seedAgent(page);
    await scopeRuntime(app, project);
    await page.getByRole('navigation', { name: 'Разделы приложения' }).getByRole('button', { name: 'Настройки', exact: true }).click();
    await page.getByRole('group', { name: 'Язык интерфейса', exact: true }).getByRole('button', { name: 'English' }).click();
    await page.locator('html[lang=en]').waitFor();
    await openPanel(page, 'Navigation');
    await page.getByRole('button', { name: 'Back to workspace', exact: true }).click();
    await page.getByRole('button', { name: 'Open folder', exact: true }).click();
    await openPanel(page, 'Context');

    const context = page.getByRole('group', { name: 'Context tools', exact: true });
    const files = page.getByRole('region', { name: 'Project files', exact: true });
    await files.getByRole('navigation', { name: 'Folder path' }).getByRole('button', { name: basename(project), exact: true }).waitFor();
    await files.getByRole('list', { name: 'Files and folders' }).getByRole('button', { name: filename, exact: true }).click();
    const preview = files.getByRole('figure', { name: 'File preview', exact: true });
    assert.equal(await preview.locator('pre').textContent(), working + '\n');
    await preview.getByRole('button', { name: 'Restore from index', exact: true }).click();
    const restore = page.getByRole('dialog', { name: 'Restore from the Git index' });
    await restore.getByRole('button', { name: 'Confirm restore', exact: true }).waitFor();
    assert.match(await restore.locator('pre').textContent(), new RegExp('\\+' + staged));
    await restore.getByRole('button', { name: 'Cancel', exact: true }).click();
    await restore.waitFor({ state: 'hidden' });
    assert.equal(await readFile(join(project, filename), 'utf8'), working + '\n');

    await context.getByRole('button', { name: 'Diff', exact: true }).click();
    const diff = page.getByRole('region', { name: 'Git changes', exact: true });
    const mode = diff.getByRole('group', { name: 'Change group' });
    await mode.getByRole('button', { name: 'Unstaged', exact: true, pressed: true }).waitFor();
    assert.match(await diff.locator('pre[aria-label="Diff text"]').textContent(), new RegExp('\\+' + working));
    await mode.getByRole('button', { name: 'Staged', exact: true }).click();
    await diff.getByText('No staged changes.', { exact: true }).waitFor();

    await page.getByRole('button', { name: 'Chat with an agent', exact: true }).click();
    const picker = page.getByRole('dialog', { name: 'New chat with an agent' });
    await picker.getByLabel('Revision for this chat').selectOption(revision);
    await picker.getByRole('button', { name: 'Create chat', exact: true }).click();
    await picker.waitFor({ state: 'hidden' });
    await context.getByRole('button', { name: 'Browser', exact: true }).click();
    const browser = page.getByRole('region', { name: 'Shared browser', exact: true });
    const address = browser.getByRole('textbox', { name: 'Browser address', exact: true });
    await address.fill(url);
    await address.press('Enter');
    await browser.getByRole('button', { name: pageTitle, exact: true, pressed: true }).waitFor();
    await browser.getByRole('button', { name: 'Reload page', exact: true }).waitFor();
    assert.equal(await address.inputValue(), url);
    await browser.getByText('Shared tab with Pi', { exact: true }).waitFor();
    assert.equal((await applySampleInput(app)).outcome, 'applied');
    await browser.getByText('Pi is taking an action', { exact: true }).waitFor();
    assert.equal(await browser.getByRole('group', { name: 'Confirm Pi action', exact: true }).count(), 0);
    assert.equal(await app.evaluate(async ({ webContents }, fixtureUrl) => {
      const child = webContents.getAllWebContents().find(item => item.getURL() === fixtureUrl);
      return child?.executeJavaScript('document.querySelector("#sample").dataset.clicked');
    }, url), '1');
    assert.deepEqual(errors, []);
    console.log('English project context verified with Unicode names, Git content and shared browser input on loopback.');
  } finally {
    try { if (app) await closeApp(app); }
    finally {
      fixtureServer.close();
      const target = await realpath(fixture);
      assert.equal(dirname(target), tmp);
      assert.ok(basename(target).startsWith('pi-pa-desktop-project-locale-'));
      await rm(target, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

main().catch(failure => {
  console.error(failure);
  process.exitCode = 1;
});
