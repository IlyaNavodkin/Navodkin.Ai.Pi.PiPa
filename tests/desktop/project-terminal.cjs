const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdir, mkdtemp, realpath, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, isAbsolute, join, relative, resolve, sep } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { _electron: electron } = require('playwright-core');

const repo = resolve(__dirname, '../..');
const prefix = 'pi-pa-desktop-terminal-';

function sidebar(page) {
  return page.getByRole('complementary', { name: 'Проекты и чаты', exact: true });
}

function picked(button) {
  return button.and(button.page().locator('[aria-current=true]'));
}

function projectButton(page, folder) {
  return sidebar(page).getByRole('button', { name: basename(folder), exact: true });
}

async function openProject(app, page, folder) {
  await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }); }, folder);
  await sidebar(page).getByRole('button', { name: 'Открыть папку', exact: true }).click();
  await picked(projectButton(page, folder)).waitFor();
}

async function selectProject(page, folder) {
  const project = projectButton(page, folder);
  await project.click();
  await picked(project).waitFor();
}

async function selectChat(page, title) {
  const chat = sidebar(page).getByRole('button', { name: title, exact: true });
  await chat.click();
  await picked(chat).waitFor();
  await page.getByRole('heading', { name: title, exact: true }).waitFor();
}

function terminal(page) {
  return page.getByRole('region', { name: 'Терминал проекта', exact: true });
}

function terminalAction(region, name) {
  return region.getByRole('button', { name, exact: true }).and(region.page().locator(':enabled'));
}

async function showTerminal(page) {
  const context = page.getByRole('group', { name: 'Боковые панели', exact: true }).getByRole('button', { name: 'Контекст', exact: true });
  if (await context.getAttribute('aria-pressed') !== 'true') await context.click();
  const region = terminal(page);
  if (!await region.isVisible()) {
    await page.getByRole('group', { name: 'Инструменты контекста', exact: true })
      .getByRole('button', { name: 'Терминал', exact: true }).click();
  }
  await region.waitFor();
  return region;
}

function terminalInput(region) {
  return region.locator('.xterm-helper-textarea[aria-disabled=false]');
}

async function waitForRows(region, select, label) {
  const rows = region.locator('.xterm-accessibility-tree [role="listitem"], .xterm-rows > div');
  const until = Date.now() + 10_000;
  let visible = [];
  do {
    visible = (await rows.allTextContents()).map(text => text.trim());
    const found = select(visible);
    if (found) return found;
    await delay(25);
  } while (Date.now() < until);
  assert.fail('Terminal did not show ' + label + '\n' + visible.filter(Boolean).slice(-12).join('\n'));
}

function waitForOutput(region, ...expected) {
  return waitForRows(region, rows => expected.every(item => rows.includes(item)), expected.join(', '));
}

async function startTerminal(region) {
  await terminalAction(region, 'Открыть терминал').click();
  await terminalAction(region, 'Остановить терминал').waitFor();
  await waitForRows(region, rows => rows.some(text => /^PS [A-Z]:[\\/]/i.test(text)), 'PowerShell prompt');
}

async function command(region, value) {
  await terminalInput(region).focus();
  await region.page().keyboard.type(value);
  await region.page().keyboard.press('Enter');
}

function psString(value) {
  return "'" + value.replaceAll("'", "''") + "'";
}

async function checkDirectory(region, folder, marker) {
  await command(region, `if ((Get-Location).Path -eq ${psString(folder)}) { 'R13'+'_${marker}' }`);
  await waitForOutput(region, `R13_${marker}`);
}

async function shellNumber(region, marker, expression) {
  await command(region, `'R13'+'_${marker}_'+(${expression})`);
  const pattern = new RegExp(`^R13_${marker}_(\\d+)$`);
  const match = await waitForRows(region, rows => rows.map(text => pattern.exec(text)).find(Boolean)?.[1], marker);
  return Number(match);
}

async function resizeTerminal(page, region) {
  const before = await shellNumber(region, 'WIDTH', '$Host.UI.RawUI.WindowSize.Width');
  const separator = page.locator('[data-panel=context]').getByRole('separator');
  const dockWidth = await separator.getAttribute('aria-valuenow');
  await separator.press('End');
  if (await separator.getAttribute('aria-valuenow') === dockWidth) await separator.press('Home');
  assert.notEqual(await separator.getAttribute('aria-valuenow'), dockWidth);
  await command(region, `$deadline = (Get-Date).AddSeconds(5); do { if ($Host.UI.RawUI.WindowSize.Width -ne ${before}) { 'R13'+'_RESIZED'; break }; Start-Sleep -Milliseconds 80 } while ((Get-Date) -lt $deadline)`);
  await waitForOutput(region, 'R13_RESIZED');
}

async function waitForShellExit(pid) {
  const until = Date.now() + 10_000;
  do {
    try { process.kill(pid, 0); }
    catch (error) { if (error.code === 'ESRCH') return; throw error; }
    await delay(25);
  } while (Date.now() < until);
  assert.fail(`PowerShell process ${pid} still exists after the terminal closed`);
}

async function closeApp(app) {
  const child = app.process();
  const signal = AbortSignal.timeout(20_000);
  try { await Promise.race([app.close(), once(signal, 'abort').then(() => { throw new Error('Electron quit timed out.'); })]); }
  finally { if (child.exitCode === null && child.signalCode === null) child.kill(); }
}

async function main() {
  assert.equal(process.platform, 'win32', 'The project PowerShell terminal requires Windows.');
  const [option, packagePath, ...unexpected] = process.argv.slice(2);
  assert.ok(option === undefined || (option === '--distribution' && packagePath && unexpected.length === 0),
    'Usage: node tests/desktop/project-terminal.cjs [--distribution <package-outside-source-tree>]');
  const distribution = packagePath ? await realpath(resolve(packagePath)) : undefined;
  if (distribution) {
    const fromSource = relative(await realpath(repo), distribution);
    assert.ok(isAbsolute(fromSource) || fromSource.startsWith('..' + sep), 'Use a package outside the source tree.');
  }
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, prefix));
  const profile = join(root, 'profile');
  const pi = join(root, 'pi');
  const appData = join(root, 'app-data');
  const alpha = join(root, 'Terminal alpha');
  const beta = join(root, 'Terminal beta');
  let app;
  let failure;
  try {
    await Promise.all([mkdir(alpha), mkdir(beta), mkdir(pi), mkdir(appData)]);
    const executablePath = distribution ? join(distribution, 'pi-pa.exe') : require('electron');
    const env = { ...process.env, PIPA_PROFILE_DIR: profile, PI_CODING_AGENT_DIR: pi, PI_OFFLINE: '1' };
    for (const key of Object.keys(env)) if (key.toUpperCase() === 'APPDATA') delete env[key];
    env.APPDATA = appData;
    if (distribution) {
      for (const key of Object.keys(env)) if (['PATH', 'PATHEXT'].includes(key.toUpperCase())) delete env[key];
      const windows = Object.entries(env).find(([key]) => key.toUpperCase() === 'SYSTEMROOT')?.[1];
      assert.ok(windows, 'Windows system directory is unavailable.');
      env.PATH = join(windows, 'System32');
    }
    app = await electron.launch({ executablePath, args: distribution ? [] : [repo], cwd: distribution ?? repo, env, timeout: 20_000 });
    if (distribution) {
      const installed = await app.evaluate(({ app }) => ({ executable: process.execPath, root: app.getAppPath(),
        path: Object.entries(process.env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] }));
      assert.equal(await realpath(installed.executable), await realpath(executablePath));
      assert.equal(await realpath(installed.root), await realpath(join(distribution, 'resources', 'app')));
      assert.equal(installed.path, env.PATH);
    }
    const page = await require('./workflow-window.cjs')(app);
    page.setDefaultTimeout(12_000);
    await openProject(app, page, alpha);
    for (const title of ['Чат 1', 'Чат 2']) {
      await sidebar(page).getByRole('button', { name: 'Новый чат', exact: true }).click();
      await page.getByRole('heading', { name: title, exact: true }).waitFor();
    }
    await selectChat(page, 'Чат 1');
    let region = await showTerminal(page);
    await startTerminal(region);
    await checkDirectory(region, await realpath(alpha), 'CWD_A');
    const alphaPid = await shellNumber(region, 'PID', '$PID');
    await command(region, "function Get-R13Value { 'alpha' }; if ((Get-R13Value) -eq 'alpha') { 'R13'+'_SET_A' }");
    await waitForOutput(region, 'R13_SET_A');

    await command(region, "'R13'+'_LOOP'; $deadline = (Get-Date).AddSeconds(45); while ((Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 100 }");
    await waitForOutput(region, 'R13_LOOP');
    await selectChat(page, 'Чат 2');
    region = await showTerminal(page);
    await waitForOutput(region, 'R13_LOOP');
    await terminalInput(region).focus();
    await page.keyboard.press('Control+c');
    await waitForRows(region, rows => rows.includes('R13_LOOP') && rows.filter(Boolean).at(-1)?.endsWith('>'), 'prompt after Ctrl+C');
    await command(region, "if ((Get-R13Value) -eq 'alpha') { 'R13'+'_AFTER_CONTROL_C'; 'R13'+'_SECOND_LINE' }");
    await waitForOutput(region, 'R13_AFTER_CONTROL_C', 'R13_SECOND_LINE');

    await openProject(app, page, beta);
    region = await showTerminal(page);
    await startTerminal(region);
    await checkDirectory(region, await realpath(beta), 'CWD_B');
    const betaPid = await shellNumber(region, 'PID', '$PID');
    assert.notEqual(betaPid, alphaPid);
    await command(region, "if (-not (Get-Command Get-R13Value -ErrorAction SilentlyContinue)) { 'R13'+'_ISOLATED' }; function Get-R13Value { 'beta' }");
    await waitForOutput(region, 'R13_ISOLATED');

    await selectProject(page, alpha);
    region = await showTerminal(page);
    await command(region, "if ((Get-R13Value) -eq 'alpha') { 'R13'+'_BACK_A' }");
    await waitForOutput(region, 'R13_BACK_A');
    await terminalAction(region, 'Остановить терминал').click();
    await waitForShellExit(alphaPid);
    await terminalAction(region, 'Открыть терминал').waitFor();

    await selectProject(page, beta);
    region = await showTerminal(page);
    await command(region, "if ((Get-R13Value) -eq 'beta') { 'R13'+'_BACK_B' }");
    await waitForOutput(region, 'R13_BACK_B');
    await resizeTerminal(page, region);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await selectProject(page, beta);
    region = await showTerminal(page);
    await waitForOutput(region, 'R13_RESIZED');
    assert.equal(await shellNumber(region, 'PID_AFTER_RELOAD', '$PID'), betaPid);
    await command(region, "if ((Get-R13Value) -eq 'beta') { 'R13'+'_B_AFTER_RELOAD' }");
    await waitForOutput(region, 'R13_B_AFTER_RELOAD');
    await terminalInput(region).focus();
    await page.keyboard.press('Shift+Escape');
    await region.getByRole('heading', { name: basename(beta), exact: true }).and(page.locator(':focus')).waitFor();
    await closeApp(app);
    app = undefined;
    await waitForShellExit(betaPid);
    console.log('Electron verified PowerShell cwd, keyboard I/O and Ctrl+C across chats, project isolation, resize, renderer reload, explicit stop and exit cleanup.');
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try { if (app) await closeApp(app); }
    finally {
      const target = await realpath(root);
      assert.equal(dirname(target), base);
      assert.ok(relative(base, target).startsWith(prefix));
      try { await rm(target, { force: true, recursive: true, maxRetries: 3 }); }
      catch (error) {
        if (!failure) throw error;
        console.error('Could not remove the temporary terminal profile.', error.code);
      }
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
