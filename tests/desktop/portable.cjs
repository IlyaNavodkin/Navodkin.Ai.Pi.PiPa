const assert = require('node:assert/strict');
const { once } = require('node:events');
const { copyFile, cp, mkdir, mkdtemp, readdir, realpath, rm } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { basename, dirname, isAbsolute, join, relative, resolve, sep } = require('node:path');
const { _electron: electron } = require('playwright-core');
const { createPiFixture } = require('../../spikes/pi/r04.cjs');

const repo = resolve(__dirname, '../..');
const agentName = 'Агент переносимой сборки';
const fixtureTitle = 'pi-pa portable local tab';
const fixtureHeading = 'PIPA_PORTABLE_NATIVE_BROWSER';
const initialPrompt = 'PIPA_PORTABLE_FIRST';
const initialReply = 'PIPA_PORTABLE_FIRST_ANSWER';
const nextPrompt = 'PIPA_PORTABLE_RESTART';
const nextReply = 'PIPA_PORTABLE_RESTART_ANSWER';

async function createChat(page) {
  const nav = page.getByRole('navigation', { name: 'Разделы приложения' });
  await nav.getByRole('button', { name: 'Агенты', exact: true }).click();
  await page.getByRole('button', { name: 'Создать агента', exact: true }).click();
  await page.getByRole('textbox', { name: 'Имя агента', exact: true }).fill(agentName);
  assert.ok(await page.getByRole('checkbox', { name: 'Просмотр общей вкладки', exact: true }).isChecked());
  await page.getByRole('button', { name: 'Сохранить черновик', exact: true }).click();
  await page.getByText('Черновик сохранён.', { exact: true }).waitFor({timeout:30000});
  await page.getByRole('button', { name: 'Опубликовать ревизию', exact: true }).click();
  await page.getByText('Ревизия v1 опубликована.', { exact: true }).waitFor({timeout:30000});
  await require('./shell-actions.cjs').startAgentChat(page);
  const picker = page.getByRole('dialog', { name: 'Новый чат с агентом', exact: true });
  await picker.getByLabel('Ревизия для чата').selectOption({ label: `${agentName} · v1` });
  await picker.getByRole('button', { name: 'Создать чат', exact: true }).click();
  await page.getByRole('heading', { name: 'Чат 1', exact: true }).waitFor();
}

async function openLocalPage(page, url) {
  await page.getByRole('button', { name: 'Браузер', exact: true }).click();
  const browser = page.getByRole('region', { name: 'Общий браузер', exact: true });
  const address = browser.getByRole('textbox', { name: 'Адрес браузера', exact: true });
  await address.fill(url);
  await address.press('Enter');
  await browser.getByRole('button', { name: fixtureTitle, exact: true, pressed: true }).waitFor();
  await browser.getByRole('button', { name: 'Обновить страницу', exact: true }).waitFor();
}

async function send(page, text) {
  await page.getByRole('textbox', { name: 'Сообщение для Pi', exact: true }).fill(text);
  await page.getByRole('button', { name: 'Отправить', exact: true }).click();
}

async function completed(page, input, output) {
  const prompt = page.getByText(input, { exact: true }).and(page.locator('.message-user .message-body'));
  const row = page.getByRole('list', { name: 'История чата', exact: true })
    .locator('.turn[data-status=succeeded]').filter({ has: prompt });
  await row.waitFor();
  assert.equal(await row.locator('.message-agent .message-body').textContent(), output);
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
  const [output, ...unexpected] = process.argv.slice(2);
  assert.ok(output && unexpected.length === 0, 'Usage: node tests/desktop/portable.cjs <package-outside-source-tree>');
  const distribution = await realpath(resolve(output));
  const fromSource = relative(await realpath(repo), distribution);
  assert.ok(isAbsolute(fromSource) || fromSource.startsWith('..' + sep), 'Use a package outside the source tree.');
  const appPath = join(distribution, 'resources', 'app');
  assert.deepEqual((await readdir(appPath)).sort(), ['dist', 'node_modules', 'package.json']);
  assert.deepEqual((await readdir(join(appPath, 'dist'))).sort(), ['apps', 'packages']);
  assert.equal((await readdir(join(appPath, 'node_modules'))).includes('playwright-core'), false);

  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, 'pi-pa-desktop-portable-'));
  const profile = join(root, 'profile');
  const project = join(root, 'project');
  const server = createServer((_request, reply) => {
    reply.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    reply.end(`<!doctype html><meta charset="utf-8"><title>${fixtureTitle}</title><h1>${fixtureHeading}</h1>`);
  });
  let fixture;
  let app;
  let failure;
  async function launch(folder = distribution) {
    const env = Object.fromEntries(Object.entries(fixture.environment)
      .filter(([name]) => !['PATH', 'PATHEXT'].includes(name.toUpperCase())));
    const windows = Object.entries(env).find(([name]) => name.toUpperCase() === 'SYSTEMROOT')?.[1];
    assert.ok(windows, 'Windows system directory is unavailable.');
    const systemPath = join(windows, 'System32');
    app = await electron.launch({
      executablePath: join(folder, 'pi-pa.exe'), args: [], cwd: folder,
      env: { ...env, PATH: systemPath, PIPA_PROFILE_DIR: profile }, timeout: 20_000,
    });
    const installed = await app.evaluate(({ app }) => ({
      executable: process.execPath, root: app.getAppPath(),
      path: Object.entries(process.env).find(([name]) => name.toUpperCase() === 'PATH')?.[1],
    }));
    assert.equal(await realpath(installed.executable), await realpath(join(folder, 'pi-pa.exe')));
    assert.equal(await realpath(installed.root), await realpath(join(folder, 'resources', 'app')));
    assert.equal(installed.path, systemPath);
    const page = await require('./workflow-window.cjs')(app);
    page.setDefaultTimeout(12_000);
    return page;
  }

  try {
    fixture = await createPiFixture(root);
    await mkdir(project);
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    const url = `http://127.0.0.1:${server.address().port}/portable`;
    const page = await launch();
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, project);
    await page.getByRole('button', { name: 'Открыть папку' }).click();
    // Wait until project.create has finished selecting the workspace before navigating to Agents.
    await page.locator('.pp-island bdi.pp-island-screen').filter({hasText:basename(project)}).waitFor();
    await createChat(page);
    await openLocalPage(page, url);
    await send(page, initialPrompt);
    const first = await fixture.waitFor(1);
    assert.deepEqual(first.users, [initialPrompt]);
    first.toolCall('call_portable_tabs','browser_tabs',{});
    const listed=await fixture.waitFor(2);
    const active=JSON.parse(listed.context.findLast(message=>message.role==='tool').text);
    assert.equal(active.kind,'tabs');
    listed.toolCall('call_portable_browser','browser_snapshot',{tabId:active.tabId,documentId:active.documentId});
    const next=await fixture.waitFor(3);
    assert.deepEqual(next.users, [initialPrompt]);
    const savedContext = next.context.filter(message => message.role !== 'system');
    assert.deepEqual(savedContext.map(message => message.role), ['user','assistant','tool','assistant','tool']);
    const observation=JSON.parse(savedContext.at(-1).text);
    assert.equal(observation.url, url);
    assert.ok(observation.items.some(item => item.role === 'heading' && item.name === fixtureHeading));
    next.reply(initialReply);
    await completed(page, initialPrompt, initialReply);

    await closeApp(app);
    app = undefined;
    const reopened = await launch();
    await reopened.getByRole('button', { name: initialPrompt, exact: true }).click();
    await completed(reopened, initialPrompt, initialReply);
    assert.equal(fixture.count,3);
    await send(reopened, nextPrompt);
    const resumed=await fixture.waitFor(4);
    assert.deepEqual(resumed.context.filter(message => message.role !== 'system'), [
      ...savedContext, { role: 'assistant', text: initialReply }, { role: 'user', text: nextPrompt },
    ]);
    resumed.reply(nextReply);
    await completed(reopened, nextPrompt, nextReply);
    console.log('Portable Windows Electron ran directly without a Node.js PATH entry, started Core and Pi, read a local tab, and restored the transcript.');

    await closeApp(app);
    app = undefined;
    // Omit two files in a disposable copy. Never edit the distribution under test.
    const broken = join(root, 'missing components');
    const sdk = join('resources', 'app', 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'index.js');
    const runner = join('resources', 'app', 'dist', 'packages', 'core', 'native', 'rewind-runner.exe');
    await cp(distribution, broken, { recursive: true, force: false, errorOnExist: true,
      filter: file => ![sdk, runner].includes(relative(distribution, file)) });
    const degraded = await launch(broken);
    await degraded.getByRole('button', { name: initialPrompt, exact: true }).click();
    await completed(degraded, nextPrompt, nextReply);
    await degraded.getByRole('button', { name: 'Компоненты приложения · Pi SDK не найден' }).click();
    const panel = degraded.locator('.component-report');
    await panel.getByText('Нет помощника отката файлов', { exact: true }).waitFor();
    await panel.getByText('Git не найден', { exact: true }).waitFor();
    assert.match(await panel.innerText(), /Распакуйте полный архив/);
    assert.doesNotMatch(await panel.innerText(), /npm ci|build:rewind/);
    await degraded.screenshot({path:join(repo,'artifacts','ui','07-components.png'),animations:'disabled'});
    for (const file of [sdk, runner]) await copyFile(join(distribution, file), join(broken, file));
    await panel.getByRole('button', { name: 'Проверить снова' }).click();
    await panel.getByText(/Доступно моделей Pi · [1-9]/).waitFor({timeout:30000});
    assert.deepEqual(await panel.locator('strong').allTextContents(), ['Git не найден']);
    assert.equal(fixture.count, 4, 'Dependency checks must not prompt the model.');
    console.log('Missing SDK and rewind helper reported, history preserved and local catalogue recovered without a model prompt.');
  } catch (error) {
    failure = error;
  } finally {
    try { await closeApp(app); }
    finally {
      await fixture?.close();
      if (server.listening) {
        const closed = once(server, 'close');
        server.close();
        server.closeAllConnections();
        await closed;
      }
      const target = await realpath(root);
      if (dirname(target) === base && basename(target).startsWith('pi-pa-desktop-portable-')) {
        try { await rm(target, { recursive: true, force: true, maxRetries: 3 }); }
        catch (error) {
          if (!failure) throw error;
          console.error('Could not remove the temporary smoke profile.');
        }
      }
    }
  }
  if (failure) throw failure;
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
