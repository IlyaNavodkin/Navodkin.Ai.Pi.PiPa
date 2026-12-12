const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { mkdir, mkdtemp, realpath, rm } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { basename, dirname, isAbsolute, join, relative, resolve, sep } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { _electron: electron } = require('playwright-core');
const { createPiFixture } = require('../../spikes/pi/r04.cjs');
const { nativeInputWitness, manualKey } = require('./native-input-fixture.cjs');

const repo = resolve(__dirname, '../..');
const prefix = 'pi-pa-desktop-workflow-browser-';
const agentName = 'Агент схемы с браузером';
const question = 'Подтвердить результат работы во вкладке?';
const accepted = 'Результат вкладки принят';
const pageTitle = 'PIPA Workflow Browser Fixture';
const pageHeading = 'Локальная страница схемы';
const fieldLabel = 'Fixture query';
const buttonLabel = 'Apply local query';
const typedText = 'черновик Pi · проверка схемы';
const finalText = 'Значение поля применено в общей вкладке проекта.';
const runInput = 'Локальная проверка общей вкладки.';
const request = (page, input) => page.evaluate(command => window.piPa.request(command), input);

async function localSite() {
  const requests = [];
  let held;
  const server = createServer((request, response) => {
    if (request.method !== 'GET' || !['/fixture', '/held'].includes(request.url)) return response.writeHead(404).end();
    requests.push(request.url);
    if (request.url === '/held') {
      held = response;
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end(`<!doctype html><meta charset="utf-8"><title>${pageTitle}</title><h1>${pageHeading}</h1>
      <label id="query-label" for="query">${fieldLabel}</label><input id="query" aria-labelledby="query-label">
      <button id="apply" type="button">${buttonLabel}</button><output id="result"></output>
      <script>document.getElementById('apply').onclick = () => {
        document.getElementById('result').textContent = document.getElementById('query').value;
      };</script>${nativeInputWitness('query', 'apply')}`);
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    url: `${origin}/fixture`, heldUrl: `${origin}/held`, requests,
    async waitForHeldRequest() {
      const deadline = Date.now() + 8_000;
      while (!held && Date.now() < deadline) await delay(20);
      assert.ok(held, 'The navigation must reach the fixture server before stopping the load.');
    },
    async assertHeldRequestCancelled() {
      assert.ok(held);
      if (!held.destroyed) await once(held, 'close', { signal: AbortSignal.timeout(3_000) });
      assert.equal(held.writableEnded, false);
      assert.equal(requests.filter(path => path === '/held').length, 1);
    },
    async close() {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

async function openSection(page, name) {
  const navigation = page.getByRole('navigation', { name: 'Разделы приложения' });
  await navigation.getByRole('button', { name, exact: true }).click();
  await page.getByRole('heading', { name, exact: true }).waitFor();
}

async function publishAgent(page) {
  await openSection(page, 'Агенты');
  await page.getByRole('button', { name: 'Создать агента', exact: true }).click();
  await page.getByRole('textbox', { name: 'Имя агента', exact: true }).fill(agentName);
  for (const permission of ['Просмотр общей вкладки', 'Управляемый ввод Pi']) {
    await page.getByRole('checkbox', { name: permission, exact: true }).check();
  }
  await page.getByRole('button', { name: 'Сохранить черновик', exact: true }).click();
  await page.getByText('Черновик сохранён.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Опубликовать ревизию', exact: true }).click();
  await page.getByText('Ревизия v1 опубликована.', { exact: true }).waitFor();
  const { agents } = await request(page, { type: 'agent.list' });
  const [revision] = agents.find(agent => agent.name === agentName).revisions;
  assert.ok(revision.settings.piTools.includes('browser'));
  assert.ok(revision.settings.piTools.includes('browser_input'));
  return revision;
}

async function publishWorkflow(page, agentRevisionId, url) {
  const nodes = [
    { id: 'start', kind: 'start', label: 'Начало', position: { x: 0, y: 120 }, detail: '' },
    { id: 'browser', kind: 'agent', label: 'Работа с вкладкой', position: { x: 200, y: 120 },
      detail: `Проверьте вкладку, откройте ${url} и примените текст к форме.`, agentRevisionId, resultFormat: 'text', browser: true },
    { id: 'approval', kind: 'approval', label: 'Решение человека', position: { x: 400, y: 120 }, detail: question },
    { id: 'accepted', kind: 'end', label: accepted, position: { x: 600, y: 50 }, detail: '' },
    { id: 'rejected', kind: 'end', label: 'Результат вкладки отклонён', position: { x: 600, y: 190 }, detail: '' },
  ];
  const edges = [
    { id: 'to_browser', source: 'start', target: 'browser', branch: 'next' },
    { id: 'to_approval', source: 'browser', target: 'approval', branch: 'next' },
    { id: 'approve', source: 'approval', target: 'accepted', branch: 'approve' },
    { id: 'reject', source: 'approval', target: 'rejected', branch: 'reject' },
  ];
  const graph = { name: 'Схема локальной вкладки', nodes, edges };
  const saved = await request(page, { type: 'workflow.save', id: randomUUID(), expectedVersion: 0, graph });
  const published = await request(page, { type: 'workflow.publish', id: saved.id, expectedVersion: saved.draftVersion });
  const [revision] = published.revisions;
  const stored = await request(page, { type: 'workflow.revision.get', revisionId: revision.id });
  assert.equal(stored.graph.nodes.find(node => node.id === 'browser').browser, true);
  return revision;
}

async function startRun(page, workflow) {
  await openSection(page, 'Запуски');
  await page.getByRole('button', { name: 'Новый запуск', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Новый запуск workflow' });
  await dialog.getByRole('combobox', { name: 'Ревизия схемы', exact: true }).selectOption(workflow.id);
  await dialog.getByRole('textbox', { name: 'Входные данные запуска', exact: true }).fill(runInput);
  await dialog.getByRole('button', { name: 'Запустить схему', exact: true }).click();
}

const runDetail = page => page.getByRole('region', { name: 'Ход выполнения', exact: true });

async function parkedRun(page, fixture, runId, agentRevisionId) {
  await delay(250);
  assert.equal(fixture.count, 0, 'The step must not contact the model until its Browser panel is visible.');
  const run = await request(page, { type: 'workflow.run.get', runId });
  assert.equal(run.status, 'queued');
  const step = run.activations.find(item => item.nodeId === 'browser');
  assert.equal(step.status, 'queued');
  assert.equal(step.browser, true);
  assert.equal(step.waitingForBrowser, true);
  assert.deepEqual(run.approvals, []);
  const { conversations, turns } = await request(page, { type: 'snapshot' });
  const conversation = conversations.find(item => item.id === step.conversationId);
  assert.equal(conversation.managedWorkflowRunId, run.id);
  assert.equal(conversation.agentRevisionId, agentRevisionId);
  assert.equal(turns.find(item => item.id === step.turnId)?.status, 'queued');
  return { step, conversation };
}

async function displayedNativePage(app, url, ready = () => true) {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const state = await app.evaluate(({ BrowserWindow }, address) => {
      const window = BrowserWindow.getAllWindows()[0];
      const view = window.contentView.children.find(item =>
        item.webContents && item.webContents !== window.webContents && item.getVisible() && item.webContents.getURL() === address);
      if (!view) return;
      return view.webContents.executeJavaScript(`(() => ({
        title: document.title, heading: document.querySelector('h1')?.textContent,
        value: document.querySelector('#query')?.value, result: document.querySelector('#result')?.textContent,
        events: window.pipaFixtureInputEvents ?? [],
      }))()`).then(info => ({ ...info, viewId: view.webContents.id }));
    }, url);
    if (state?.title === pageTitle && ready(state)) return state;
    await delay(20);
  }
  assert.fail('The selected Browser pane did not show the expected local fixture.');
}

async function browserTools(fixture, firstCall = 1) {
  let index = firstCall;
  let call = await fixture.waitFor(index);
  assert.equal(call.users.length, 1);
  assert.ok(call.users[0].includes(runInput));
  const toolArguments = {
    browser_tabs: [], browser_navigate: ['tabId', 'documentId', 'url'], browser_snapshot: ['tabId','documentId'],
    browser_find: ['tabId', 'documentId', 'text'],
    browser_fill: ['tabId', 'documentId', 'snapshotId', 'ref', 'text'],
    browser_click: ['tabId', 'documentId', 'snapshotId', 'ref'],
  };
  for (const [name, keys] of Object.entries(toolArguments)) {
    const tool = call.tools.find(tool => tool.name === name);
    assert.ok(tool, `Expected ${name} to be available to the visible workflow step.`);
    assert.deepEqual(Object.keys(tool.parameters.properties ?? {}).sort(), keys.sort());
    assert.equal(tool.parameters.additionalProperties, false);
  }
  const users = call.users;
  return {
    async invoke(name, args, beforeResult) {
      call.toolCall(`workflow_browser_${index}`, name, args);
      await beforeResult?.();
      call = await fixture.waitFor(++index);
      assert.deepEqual(call.users, users, `${name} must return into the same active Pi turn.`);
      const tool = call.context.findLast(message => message.role === 'tool');
      assert.ok(tool, `Missing Pi result for ${name}.`);
      try { return JSON.parse(tool.text); }
      catch { assert.fail(`${name} returned text instead of browser result: ${tool.text}`); }
    },
    finish(text = finalText) { call.reply(text); },
  };
}

function scope({ tabId, documentId }) {
  assert.ok(tabId && documentId);
  return { tabId, documentId };
}

function element(snapshot, name) {
  assert.equal(snapshot.kind, 'snapshot', JSON.stringify(snapshot));
  const ref = snapshot.items.find(item => item.name === name)?.ref;
  assert.ok(snapshot.snapshotId && ref, `Missing native input reference for ${name}.`);
  return { ...scope(snapshot), snapshotId: snapshot.snapshotId, ref };
}

function checkOutcome(result, expected) {
  assert.equal(result.kind, 'input', JSON.stringify(result));
  assert.equal(result.outcome, expected, JSON.stringify(result));
  if (expected === 'applied') assert.ok(result.actionId);
}

async function driveBrowser(app, page, browser, fixture, site) {
  const address = browser.getByRole('textbox', { name: 'Адрес браузера', exact: true });
  assert.equal(await address.inputValue(), '');
  const approval = browser.getByRole('group', { name: 'Подтверждение действия Pi', exact: true });
  assert.equal(await approval.count(), 0);
  let tools;
  try { tools = await browserTools(fixture); }
  catch (error) {
    const snapshot = await request(page, { type: 'snapshot' });
    const turns = snapshot.turns.map(({ status, error: detail }) => ({ status, detail }));
    throw new Error(`Pi did not start after the native Browser panel attached. Turns: ${JSON.stringify(turns)}`, { cause: error });
  }
  const blank = await tools.invoke('browser_tabs', {});
  assert.equal(blank.kind, 'tabs', JSON.stringify(blank));
  assert.equal(blank.tabs.length, 1);
  assert.equal(blank.tabs[0].id, blank.tabId);
  const opened = await tools.invoke('browser_navigate', { ...scope(blank), url: site.url });
  checkOutcome(opened, 'applied');
  const takeSnapshot = () => tools.invoke('browser_snapshot', opened.nextTarget);
  await browser.getByRole('button', { name: pageTitle, exact: true, pressed: true }).waitFor();
  assert.equal(await address.inputValue(), site.url);
  const initial = await displayedNativePage(app, site.url);
  assert.equal(initial.heading, pageHeading);

  const observed = await takeSnapshot();
  assert.equal(observed.tabId, blank.tabId);
  const beforeTakeover = element(observed, fieldLabel);
  await manualKey(app, site.url);
  checkOutcome(await tools.invoke('browser_fill', { ...beforeTakeover, text: typedText }), 'stale_ref');
  const paused = await displayedNativePage(app, site.url);
  assert.equal(paused.viewId, initial.viewId);
  assert.equal(paused.value, '');
  assert.equal(paused.events.some(event => event.type === 'input'), false);

  const fresh = await tools.invoke('browser_find', { ...opened.nextTarget, text:fieldLabel });
  assert.ok(fresh.userRevision > observed.userRevision);
  checkOutcome(await tools.invoke('browser_fill', { ...element(fresh, fieldLabel), text: typedText }), 'applied');
  const filled = await displayedNativePage(app, site.url, info => info.value === typedText);
  assert.equal(filled.viewId, initial.viewId);
  assert.ok(filled.events.some(event => event.type === 'input' && event.target === 'field' && event.trusted && event.focused));
  const afterFill = await takeSnapshot();
  checkOutcome(await tools.invoke('browser_click', element(afterFill, buttonLabel)), 'applied');
  const clicked = await displayedNativePage(app, site.url, info => info.result === typedText);
  assert.equal(clicked.viewId, initial.viewId);
  assert.deepEqual(clicked.events.filter(event => event.target === 'button' && ['mousedown', 'mouseup', 'click'].includes(event.type))
    .map(event => [event.type, event.trusted]), [['mousedown', true], ['mouseup', true], ['click', true]]);

  const beforeHide = await takeSnapshot();
  const context = page.getByRole('group', { name: 'Боковые панели', exact: true }).getByRole('button', { name: 'Контекст', exact: true });
  await context.click();
  await browser.waitFor({ state: 'hidden' });
  checkOutcome(await tools.invoke('browser_fill', { ...element(beforeHide, fieldLabel), text: 'Не должно попасть в скрытую вкладку' }), 'rejected');
  await context.click();
  await browser.waitFor();
  const restored = await displayedNativePage(app, site.url);
  assert.equal(restored.viewId, initial.viewId);
  assert.equal(restored.value, typedText);
  assert.deepEqual(site.requests, ['/fixture']);
  assert.equal(await approval.count(), 0);
  return tools;
}

async function exerciseRun(app, page, fixture, site, projectId, workflow, agent) {
  await startRun(page, workflow);
  const detail = runDetail(page);
  const openChat = detail.getByRole('button', { name: 'Открыть чат шага', exact: true });
  await detail.getByText('Ожидает браузер', { exact: true }).waitFor();
  await openChat.waitFor();
  const { runs: [summary] } = await request(page, { type: 'workflow.run.list', projectId });
  const { conversation, step } = await parkedRun(page, fixture, summary.id, agent.id);
  await openChat.click();
  await page.getByRole('heading', { name: conversation.title, exact: true }).waitFor();
  const browser = page.getByRole('region', { name: 'Общий браузер', exact: true });
  assert.equal(await browser.isVisible(), false);
  assert.equal(await page.getByRole('textbox', { name: 'Сообщение для Pi', exact: true }).count(), 0);
  await parkedRun(page, fixture, summary.id, agent.id);
  await page.getByRole('group', { name: 'Инструменты контекста', exact: true }).getByRole('button', { name: 'Браузер', exact: true }).click();
  await browser.waitFor();

  const tools = await driveBrowser(app, page, browser, fixture, site);
  assert.deepEqual(await request(page, { type: 'workflow.approval.list', projectId }), { approvals: [] });
  tools.finish();
  await page.getByRole('list', { name: 'История чата', exact: true }).locator('.turn[data-status="succeeded"]')
    .getByText(finalText, { exact: true }).waitFor();
  await openSection(page, 'Запуски');
  await detail.getByRole('button', { name: 'Открыть запросы', exact: true }).click();
  const card = page.getByRole('article').filter({ has: page.getByRole('heading', { name: question, exact: true }) });
  await card.getByText('Данные для решения', { exact: true }).click();
  assert.equal(await card.locator('pre').textContent(), finalText);
  const pending = await request(page, { type: 'workflow.run.get', runId: summary.id });
  assert.equal(pending.status, 'waiting_approval');
  assert.equal(pending.approvals.length, 1);
  assert.deepEqual(pending.approvals[0].evidence, { kind: 'agent_text', text: finalText, turnId: step.turnId });
  await card.getByRole('button', { name: 'Одобрить', exact: true }).click();
  await page.getByText('Нет ожидающих решений.', { exact: true }).waitFor();
  await openSection(page, 'Запуски');
  await detail.getByText(accepted, { exact: true }).waitFor();
  const final = await request(page, { type: 'workflow.run.get', runId: summary.id });
  assert.equal(final.status, 'succeeded');
  assert.equal(final.approvals[0].status, 'approved');
  assert.equal(fixture.count, 11);
}

async function exerciseInterruptedNavigation(page, fixture, site, projectId, workflow) {
  const startingCount = fixture.count;
  await startRun(page, workflow);
  const detail = runDetail(page);
  await detail.getByText('Ожидает браузер', { exact: true }).waitFor();
  const { runs } = await request(page, { type: 'workflow.run.list', projectId });
  const pending = runs.find(run => run.revisionId === workflow.id && run.status === 'queued');
  assert.ok(pending, 'Expected a separate run waiting for Browser.');
  await detail.getByRole('button', { name: 'Открыть чат шага', exact: true }).click();
  const browser = page.getByRole('region', { name: 'Общий браузер', exact: true });
  if (!await browser.isVisible()) await page.getByRole('button', { name: 'Открыть панель браузера', exact: true }).click();
  await browser.waitFor();

  const tools = await browserTools(fixture, startingCount + 1);
  const tab = await tools.invoke('browser_tabs', {});
  assert.equal(tab.kind, 'tabs');
  const interrupted = await tools.invoke('browser_navigate', { ...scope(tab), url: site.heldUrl }, async () => {
    await site.waitForHeldRequest();
    await browser.getByRole('button', { name: 'Остановить загрузку', exact: true }).click();
  });
  checkOutcome(interrupted, 'unknown');
  assert.ok(interrupted.actionId);
  await site.assertHeldRequestCancelled();
  tools.finish('Переход якобы успешно завершён.');
  await page.getByRole('list', { name: 'История чата', exact: true }).locator('.turn[data-status="interrupted"]').waitFor();
  await openSection(page, 'Запуски');
  await detail.getByRole('status').and(detail.getByText('Исход неизвестен', { exact: true })).waitFor();
  const end = await request(page, { type: 'workflow.run.get', runId: pending.id });
  assert.equal(end.status, 'interrupted');
  assert.deepEqual(end.activations.map(step => [step.nodeId, step.status]), [['start', 'succeeded'], ['browser', 'interrupted']]);
  assert.deepEqual(end.approvals, []);
  assert.deepEqual(await request(page, { type: 'workflow.approval.list', projectId }), { approvals: [] });
  assert.equal(fixture.count, startingCount + 3);
}

async function main() {
  const [option, packagePath, ...unexpected] = process.argv.slice(2);
  assert.ok(option === undefined || (option === '--distribution' && packagePath && unexpected.length === 0),
    'Usage: node tests/desktop/workflow-browser.cjs [--distribution <package-outside-source-tree>]');
  const distribution = packagePath ? await realpath(resolve(packagePath)) : undefined;
  if (distribution) {
    const fromSource = relative(await realpath(repo), distribution);
    assert.ok(isAbsolute(fromSource) || fromSource.startsWith(`..${sep}`), 'Use a package outside the source tree.');
  }
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, prefix));
  const profile = join(root, 'profile');
  const project = join(root, 'project');
  let app;
  let fixture;
  let site;
  try {
    await mkdir(project);
    fixture = await createPiFixture(root, { toolDefinitions: true });
    site = await localSite();
    const executablePath = distribution ? join(distribution, 'pi-pa.exe') : require('electron');
    const env = { ...fixture.environment, PIPA_PROFILE_DIR: profile };
    if (distribution) {
      for (const key of Object.keys(env)) if (['PATH', 'PATHEXT'].includes(key.toUpperCase())) delete env[key];
      const windows = Object.entries(env).find(([key]) => key.toUpperCase() === 'SYSTEMROOT')?.[1];
      assert.ok(windows, 'Windows system directory is unavailable.');
      env.PATH = join(windows, 'System32');
    }
    app = await electron.launch({ executablePath, args: distribution ? [] : [repo], cwd: distribution ?? repo, env, timeout: 20_000 });
    if (distribution) {
      const installed = await app.evaluate(({ app }) => ({ executable: process.execPath, root: app.getAppPath() }));
      assert.equal(await realpath(installed.executable), await realpath(executablePath));
      assert.equal(await realpath(installed.root), await realpath(join(distribution, 'resources', 'app')));
    }
    const page = await require('./workflow-window.cjs')(app);
    page.setDefaultTimeout(13_000);
    await app.evaluate(({ BrowserWindow, dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
      const window = BrowserWindow.getAllWindows()[0];
      window.focus();
    }, project);
    await page.getByRole('button', { name: 'Открыть папку' }).click();
    await page.getByRole('button', { name: 'Новый чат', exact: true }).waitFor();
    const { projects: [registered] } = await request(page, { type: 'snapshot' });
    const agent = await publishAgent(page);
    const workflow = await publishWorkflow(page, agent.id, site.url);
    await exerciseRun(app, page, fixture, site, registered.id, workflow, agent);
    console.log('Electron verified shared workflow browsing, trusted native input and human approval evidence.');
    await exerciseInterruptedNavigation(page, fixture, site, registered.id, workflow);
    console.log('Electron verified that stopping an active navigation interrupts the workflow without approval or replay.');
  } finally {
    try { await app?.close(); }
    finally {
      await site?.close();
      await fixture?.close();
      const actual = await realpath(root);
      if (relative(base, dirname(actual)) === '' && basename(actual).startsWith(prefix)) {
        await rm(actual, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
