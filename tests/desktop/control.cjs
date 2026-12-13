const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { mkdir, mkdtemp, rm } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const { _electron: electron } = require('playwright-core');
const { nativeInputWitness } = require('./native-input-fixture.cjs');

const repo = resolve(__dirname, '../..');
const heading = 'PIPA_CONTROL_FIXTURE';
const buttonName = 'Click fixture';
const inputName = 'Fixture text';
const fieldValue = 'pipa fixture input';
const note = 'pipa fixture annotation';
const marker = 'PIPA_CONTROL_DONE';
const queuedMarker = 'PIPA_QUEUE_CANCELLED_FIXTURE';

function fixtureServer(requestCounts) {
  return createServer((request, response) => {
    const path = new URL(request.url, 'http://127.0.0.1').pathname;
    if (Object.hasOwn(requestCounts, path)) requestCounts[path]++;
    if (path === '/download') {
      response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="fixture.txt"' });
      response.end('Synthetic download.');
      return;
    }
    const second = path === '/second';
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    if (path === '/frame') {
      response.end('<!doctype html><button>Inner frame fixture</button>');
      return;
    }
    response.end(`<!doctype html><meta charset="utf-8"><title>${second ? 'Control second' : 'Control fixture'}</title>
      <main style="padding: 20px; font: 16px system-ui">
        <h1>${second ? 'Second document' : heading}</h1>
        <button id="click" type="button">${buttonName}</button>
        <label for="entry">${inputName}</label><input id="entry" type="text">
        <p>Clicks: <output id="count">0</output></p><p>Entered: <output id="echo"></output></p>
        <iframe src="/frame" title="Local fixture frame"></iframe>
      </main>
      <script>
        let count = 0;
        document.querySelector('#click').addEventListener('click', () => {
          document.querySelector('#count').textContent = String(++count);
        });
        document.querySelector('#entry').addEventListener('input', (event) => {
          document.querySelector('#echo').textContent = event.currentTarget.value;
        });
      </script>${nativeInputWitness('entry', 'click')}`);
  });
}

async function exerciseNativeControl(app, origin) {
  await app.evaluate(async ({ BrowserWindow }, fixture) => {
    const nodeRequire = process.mainModule.require.bind(process.mainModule);
    const assert = nodeRequire('node:assert/strict');
    const { randomUUID } = nodeRequire('node:crypto');
    const { setTimeout } = nodeRequire('node:timers/promises');
    const { BrowserRuntime } = nodeRequire(fixture.runtime);
    const window = new BrowserWindow({ width: 760, height: 600, show: true });
    let state;
    const runtime = new BrowserRuntime(window, (next) => { state = next; });
    const scope = { projectId: randomUUID(), conversationId: randomUUID() };
    const command = (fields) => runtime.handle({ projectId: scope.projectId, ...fields });
    let authorizations = 0;
    const authorize = async () => { authorizations++; return true; };
    function holdAuthorization() {
      const entered = Promise.withResolvers();
      const proceed = Promise.withResolvers();
      return { async wait() {
        assert.ok(await Promise.race([entered.promise.then(() => true), setTimeout(3000, false, { ref: false })]),
          'Action should reach Core authorization');
      }, release: proceed.resolve,
        async authorize() { entered.resolve(); await proceed.promise; return authorize(); } };
    }

    async function until(predicate, description, timeout = 8000, diagnose) {
      const end = Date.now() + timeout;
      while (Date.now() < end) {
        const value = await predicate();
        if (value) return value;
        await setTimeout(30);
      }
      assert.fail(diagnose ? `${description}. ${JSON.stringify(diagnose())}` : description);
    }
    const nativeViews = () => window.contentView.children.filter((child) => child.webContents && child.webContents !== window.webContents && !child.webContents.isDestroyed());
    const contents = () => nativeViews().find((child) => child.webContents.getURL().startsWith(fixture.origin + '/'))?.webContents;
    const dom = () => contents().executeJavaScript(`(() => ({
      clicks: document.querySelector('#count').textContent,
      value: document.querySelector('#entry').value,
      echo: document.querySelector('#echo').textContent,
    }))()`);
    const snapshot = () => {
      const tab = state.tabs.find(item => item.id === state.activeTabId);
      return runtime.observe({ ...scope, type: 'snapshot', target: {tabId:tab.id, documentId:tab.documentId} });
    };
    async function visit(path, title) {
      const url = fixture.origin + path;
      command({ type: 'navigate', url });
      const activeTab = () => state?.tabs.find((item) => item.id === state.activeTabId);
      const diagnose = () => {
        const tab = activeTab();
        return {
          windowVisible: window.isVisible(), windowMinimized: window.isMinimized(),
          tabPresent: Boolean(tab), tabMatches: tab?.url === url, tabLoading: tab?.loading ?? null, tabError: Boolean(tab?.error),
          nativeViews: nativeViews().map((view) => ({
            visible: view.getVisible(), fixtureUrl: view.webContents.getURL() === url,
            expectedTitle: view.webContents.getTitle() === title, loadingMainFrame: view.webContents.isLoadingMainFrame(),
          })),
        };
      };
      await until(() => {
        if (activeTab()?.error) assert.fail(`Electron reported a fixture load error. ${JSON.stringify(diagnose())}`);
        const attached = contents();
        return attached?.getURL() === url && !attached.isLoadingMainFrame() && attached.getTitle() === title &&
          activeTab()?.url === url && activeTab()?.loading === false;
      }, `Expected an attached and loaded ${title} tab`, 25_000, diagnose);
    }
    function request(observation, elementName, operation) {
      const { tabId, documentId, snapshotId } = observation;
      const ref = observation.items.find((item) => item.name === elementName)?.ref;
      assert.ok(tabId && documentId && snapshotId && ref, `Missing scoped reference for ${elementName}`);
      return { ...scope, type: 'input', target: { tabId, documentId, snapshotId, ref }, operation, actionId: randomUUID() };
    }
    try {
      await window.loadURL('about:blank');
      window.show();
      const layout = { type: 'layout', canControl: true, bounds: { x: 16, y: 30, width: 650, height: 440 } };
      command({ ...layout, conversationId: scope.conversationId, canControl: false, bounds: { x: 8, y: 8, width: 680, height: 490 } });
      await visit('/fixture', 'Control fixture');
      await assert.rejects(runtime.observe({ ...scope, conversationId: randomUUID(), type: 'snapshot' }));
      const readOnly = await snapshot();
      assert.ok(readOnly.items.some((item) => item.name === fixture.heading));
      assert.ok(readOnly.items.every((item) => item.ref === undefined));
      command({ ...layout, conversationId: scope.conversationId, bounds: { x: 8, y: 8, width: 680, height: 490 } });
      await until(() => contents().executeJavaScript(`document.querySelector('iframe').contentDocument?.body?.textContent.includes('Inner frame fixture')`),
        'The page should render its same-origin frame for the person');
      assert.ok(!(await snapshot()).items.some(item => item.name.includes('Inner frame fixture')));
      assert.equal(await contents().executeJavaScript('window.open("/popup", "_blank") === null'), true);
      const { once } = nodeRequire('node:events');
      const downloading = once(contents().session, 'will-download', { signal: AbortSignal.timeout(6000) });
      contents().downloadURL(fixture.origin + '/download');
      const [downloadEvent] = await downloading;
      assert.equal(downloadEvent.defaultPrevented, true);

      const denied = request(await snapshot(), fixture.buttonName, { kind: 'click' });
      let checkedByCore = 0;
      assert.equal((await runtime.input(denied, async () => { checkedByCore++; return false; })).outcome, 'rejected');
      assert.equal(checkedByCore, 1);
      assert.equal((await dom()).clicks, '0');

      const fill = request(await snapshot(), fixture.inputName, { kind: 'fill', text: fixture.fieldValue });
      const resize = holdAuthorization();
      const filling = runtime.input(fill, resize.authorize);
      try {
        await resize.wait();
        assert.equal((await dom()).value, '');
        contents().setZoomFactor(1.25);
        command({ ...layout, conversationId: scope.conversationId });
      } finally { resize.release(); }
      assert.equal((await filling).outcome, 'stale_ref');
      assert.deepEqual(await dom(), { clicks: '0', value: '', echo: '' });
      const resizedFill = request(await snapshot(), fixture.inputName, { kind: 'fill', text: fixture.fieldValue });
      assert.equal((await runtime.input(resizedFill, authorize)).outcome, 'applied');
      assert.deepEqual(await dom(), { clicks: '0', value: fixture.fieldValue, echo: fixture.fieldValue });

      const click = request(await snapshot(), fixture.buttonName, { kind: 'click' });
      assert.equal((await runtime.input(click, authorize)).outcome, 'applied');
      // Electron can acknowledge dispatch before Chromium has run the page's click listener.
      await until(async () => (await dom()).clicks === '1', 'Expected the native click to reach the button');
      const observedInput = await contents().executeJavaScript('window.pipaFixtureInputEvents');
      assert.deepEqual({
        mouse: observedInput.filter(event => event.target === 'button' && ['mousedown', 'mouseup', 'click'].includes(event.type))
          .map(({ type, trusted }) => [type, trusted]),
        typed: observedInput.some(event => event.target === 'field' && event.type === 'input' && event.trusted && event.focused),
      }, { mouse: [['mousedown', true], ['mouseup', true], ['click', true]], typed: true });
      assert.equal(authorizations, 3);
      contents().setZoomFactor(1);

      await contents().executeJavaScript(`(() => {
        const range = document.createRange();
        range.selectNodeContents(document.querySelector('h1'));
        const selection = document.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      })()`);
      const annotation = await runtime.annotation({ ...scope, note: fixture.note });
      assert.equal(annotation.note, fixture.note);
      assert.equal(annotation.quote, fixture.heading);
      assert.equal(annotation.url, fixture.origin + '/fixture');
      assert.equal(annotation.conversationId, scope.conversationId);

      const previous = await snapshot();
      const cancelled = request(previous, fixture.buttonName, { kind: 'click' });
      const takeover = holdAuthorization();
      const cancelling = runtime.input(cancelled, takeover.authorize);
      try {
        await takeover.wait();
        const active = contents();
        active.focus();
        const observedMouse = once(active, 'before-mouse-event', { signal: AbortSignal.timeout(6000) });
        const position = { x: 4, y: 4, button: 'left', clickCount: 1 };
        active.sendInputEvent({ type: 'mouseDown', ...position });
        active.sendInputEvent({ type: 'mouseUp', ...position });
        await observedMouse;
      } finally { takeover.release(); }
      assert.ok(['rejected', 'stale_ref'].includes((await cancelling).outcome));
      assert.equal((await dom()).clicks, '1');
      const afterMouse = await snapshot();
      assert.ok(afterMouse.items.some(item => item.name === fixture.heading));
      const oldTarget = { ...cancelled, actionId: randomUUID() };
      assert.equal((await runtime.input(oldTarget, authorize)).outcome, 'stale_ref');
      assert.ok(afterMouse.userRevision > previous.userRevision);
      assert.ok(afterMouse.items.some(item => item.name === fixture.buttonName && item.ref));
      assert.equal((await dom()).clicks, '1');

      const beforeSpa = await snapshot();
      await contents().executeJavaScript(`history.pushState({}, '', '/fixture#route')`);
      await until(() => state.tabs.some(tab => tab.url.endsWith('#route')), 'Expected the new same-document route');
      assert.notEqual((await snapshot()).documentId, beforeSpa.documentId);
      assert.equal((await runtime.input(request(beforeSpa, fixture.buttonName, { kind: 'click' }), authorize)).outcome, 'stale_ref');

      await visit('/second', 'Control second');
      assert.notEqual((await snapshot()).documentId, previous.documentId);
      const stale = request(previous, fixture.buttonName, { kind: 'click' });
      assert.equal((await runtime.input(stale, authorize)).outcome, 'stale_ref');
      assert.equal((await dom()).clicks, '0');
      assert.equal(authorizations, 4);

      const uniqueTarget = request(await snapshot(), fixture.buttonName, { kind: 'click' });
      const ambiguity = holdAuthorization();
      const becomingAmbiguous = runtime.input(uniqueTarget, ambiguity.authorize);
      try {
        await ambiguity.wait();
        await contents().executeJavaScript(`(() => {
          const duplicate = document.createElement('a');
          duplicate.href = '#second';
          duplicate.textContent = document.querySelector('#click').textContent.toUpperCase();
          document.querySelector('main').append(duplicate);
        })()`);
      } finally { ambiguity.release(); }
      assert.equal((await becomingAmbiguous).outcome, 'stale_ref');
      assert.equal((await dom()).clicks, '0');
      const ambiguous = await snapshot();
      assert.ok(ambiguous.items.every(item => !item.ref || item.name.toLowerCase() !== fixture.buttonName.toLowerCase()));

      const cookieUrl = fixture.origin + '/';
      await contents().session.cookies.set({ url: cookieUrl, name: 'project-fixture', value: 'primary' });
      const other = { projectId: randomUUID(), conversationId: randomUUID() };
      runtime.handle({ ...layout, ...other });
      runtime.handle({ ...other, type: 'navigate', url: fixture.origin + '/second' });
      await until(() => state.projectId === other.projectId && contents()?.getTitle() === 'Control second', 'The second project should open its own view');
      assert.deepEqual(await contents().session.cookies.get({ url: cookieUrl, name: 'project-fixture' }), []);
      state = runtime.handle({ ...layout, ...scope });
      await until(() => state.projectId === scope.projectId && contents()?.getTitle() === 'Control second', 'The first project should restore its view');
      assert.equal((await contents().session.cookies.get({ url: cookieUrl, name: 'project-fixture' }))[0]?.value, 'primary');

      const beforeCrash = await snapshot();
      contents().forcefullyCrashRenderer();
      await until(() => state.tabs.some(tab => /остановилась/.test(tab.error ?? '')), 'A crashed tab must emit a visible error');
      await assert.rejects(snapshot());
      await visit('/second', 'Control second');
      assert.notEqual((await snapshot()).documentId, beforeCrash.documentId);
    } finally {
      runtime.close();
      if (!window.isDestroyed()) window.destroy();
    }
  }, { origin, runtime: join(repo, 'dist/apps/desktop/main/browser-runtime.js'), heading, buttonName, inputName, fieldValue, note });
  console.log('Verified Electron authorization, annotation and shared input plus frame, popup, download, zoom, SPA, project cookie and crash boundaries.');
}

function fixturePage(app, origin, script) {
  return app.evaluate(({ BrowserWindow }, { origin, script }) => {
    const pane = BrowserWindow.getAllWindows()[0].contentView.children.find((child) => child.webContents?.getURL().startsWith(origin + '/'));
    if (!pane) throw new Error('The local fixture is not attached to the Electron window.');
    return pane.webContents.executeJavaScript(script);
  }, { origin, script });
}

const selectHeading = `(() => {
  const range = document.createRange();
  range.selectNodeContents(document.querySelector('h1'));
  const selection = document.getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
})()`;

const readFixture = `(() => ({
  clicks: document.querySelector('#count').textContent,
  value: document.querySelector('#entry').value,
  echo: document.querySelector('#echo').textContent,
}))()`;

async function holdFirstLiveFill(app) {
  await app.evaluate((_, runtimePath) => {
    const nodeRequire = process.getBuiltinModule('node:module').createRequire(runtimePath);
    const { BrowserRuntime } = nodeRequire(runtimePath);
    const input = BrowserRuntime.prototype.input;
    const ready = Promise.withResolvers();
    const held = Promise.withResolvers();
    globalThis.pipaLiveFillGate = { entered: ready.promise, release: held.resolve };
    BrowserRuntime.prototype.input = function (request, authorize, signal) {
      if (request.operation.kind !== 'fill') return input.call(this, request, authorize, signal);
      BrowserRuntime.prototype.input = input;
      return input.call(this, request, async () => {
        ready.resolve();
        await held.promise;
        return authorize();
      }, signal);
    };
  }, join(repo, 'dist/apps/desktop/main/browser-runtime.js'));
  return {
    wait: () => app.evaluate(() => Promise.race([globalThis.pipaLiveFillGate.entered,
      process.getBuiltinModule('node:timers/promises').setTimeout(90_000, undefined, { ref: false })
        .then(() => { throw new Error('Pi did not reach browser fill authorization.'); })])),
    release: () => app.evaluate(() => globalThis.pipaLiveFillGate.release()),
  };
}

async function exerciseLiveControl(app, page, origin, project) {
  await app.evaluate(({ BrowserWindow, dialog, screen }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    const { width, height } = screen.getPrimaryDisplay().workAreaSize;
    BrowserWindow.getAllWindows()[0].setSize(Math.min(width, 1520), Math.min(height, 960));
  }, project);
  await page.getByRole('button', { name: 'Открыть папку' }).click();
  await page.getByRole('button', { name: 'Новый чат' }).waitFor();
  await page.getByRole('navigation', { name: 'Разделы приложения' }).getByRole('button', { name: 'Агенты' }).click();
  await page.getByRole('button', { name: 'Создать агента' }).click();
  await page.getByRole('textbox', { name: 'Имя агента' }).fill('Браузерный smoke');
  await page.getByRole('checkbox', { name: 'Просмотр общей вкладки' }).check();
  await page.getByRole('checkbox', { name: 'Управляемый ввод Pi' }).check();
  await page.getByRole('button', { name: 'Сохранить черновик' }).click();
  await page.getByText('Черновик сохранён.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Опубликовать ревизию' }).click();
  await page.getByText('Ревизия v1 опубликована.', { exact: true }).waitFor();

  await require('./shell-actions.cjs').startAgentChat(page);
  const picker = page.getByRole('dialog', { name: 'Новый чат с агентом' });
  await picker.getByLabel('Ревизия для чата').selectOption({ label: 'Браузерный smoke · v1' });
  await picker.getByRole('button', { name: 'Создать чат', exact: true }).click();
  await page.getByRole('heading', { name: 'Чат 1', exact: true }).waitFor();

  await page.getByRole('button', { name: 'Браузер', exact: true }).click();
  const browser = page.getByRole('region', { name: 'Общий браузер' });
  const address = browser.getByRole('textbox', { name: 'Адрес браузера' });
  await address.fill(origin + '/fixture');
  await address.press('Enter');
  await browser.getByRole('button', { name: 'Control fixture', exact: true, pressed: true }).waitFor();

  await require('./region-capture.cjs')(page,browser);
  const attachment = page.getByRole('form', { name: 'Отправка сообщения' }).getByRole('region', { name: 'Аннотация браузера' });
  const preview = await require('./open-chip.cjs')(attachment);
  await preview.getByRole('textbox',{name:'Текст аннотации'}).fill(note);
  await preview.getByRole('checkbox',{name:'Передать PNG модели'}).uncheck();
  await preview.locator('.pp-mark-card img').waitFor();
  await attachment.locator('.pp-chip-label').click();

  await browser.getByText('Общая вкладка с Pi', {exact:true}).waitFor();
  const gate = await holdFirstLiveFill(app);
  await page.getByRole('textbox', { name: 'Сообщение для Pi' }).fill([
    'This is a local test fixture. Use browser_tabs to get tabId and documentId, then browser_snapshot to find the test controls.',
    `Use browser_fill once to put ${JSON.stringify(fieldValue)} in the field named ${JSON.stringify(inputName)}.`,
    `After the fill is applied, call browser_snapshot again and use browser_click once on ${JSON.stringify(buttonName)}.`,
    `After both actions are applied, reply exactly ${marker}. Use no other tools.`,
  ].join(' '));
  await page.getByRole('button', { name: 'Отправить' }).click();

  const active = historyTurn(page, marker);
  const terminal = active.and(page.locator('[data-status=succeeded], [data-status=failed], [data-status=interrupted], [data-status=cancelled]'));
  try {
    const result = await Promise.race([
      gate.wait().then(() => 'authorizing'),
      terminal.waitFor({ timeout: 90_000 }).then(() => 'terminal'),
    ]);
    assert.equal(result, 'authorizing', 'Pi ended the turn before reaching browser fill authorization.');
    await verifyQueueRemoval(page, active);
    assert.deepEqual(await fixturePage(app, origin, readFixture), { clicks: '0', value: '', echo: '' });
    assert.equal(await browser.getByRole('group', { name: 'Подтверждение действия Pi', exact: true }).count(), 0);
  } finally { await gate.release(); }

  await terminal.waitFor({ timeout: 90_000 });
  assert.equal(await terminal.getAttribute('data-status'), 'succeeded');
  assert.ok((await terminal.locator('.message-agent .message-body').textContent()).includes(marker));
  assert.deepEqual(await fixturePage(app, origin, readFixture), { clicks: '1', value: fieldValue, echo: fieldValue });
  await browser.getByText('Общая вкладка с Pi', {exact:true}).waitFor();
  await verifyAnnotation(page);
  const activity = await verifyActivity(terminal);
  console.log('Verified one real Pi chat turn, a queued message removed before action dispatch, two applied tools and token counts.');
  return activity;
}

function historyTurn(page, text) {
  return page.getByRole('list', { name: 'История чата' }).locator('.turn').filter({ hasText: text });
}

async function verifyQueueRemoval(page, active) {
  const timeout = 3000;
  assert.equal(await active.getAttribute('data-status', { timeout }), 'running');
  await page.getByRole('textbox', { name: 'Сообщение для Pi' }).fill(queuedMarker, { timeout });
  await page.getByRole('button', { name: 'В очередь', exact: true }).click({ timeout });
  const queued = page.locator('.pp-queue li').filter({hasText:queuedMarker});
  await queued.waitFor({ timeout });
  await queued.getByRole('button', { name: 'Убрать из очереди', exact: true }).click({ timeout });
  await historyTurn(page, queuedMarker).and(page.locator('[data-status="cancelled"]')).waitFor({ timeout });
  assert.equal(await active.getAttribute('data-status', { timeout }), 'running');
}

async function verifyActivity(turn) {
  const tools = turn.getByRole('list', { name: 'Инструменты Pi' });
  for (const name of ['browser_fill', 'browser_click']) {
    const row = tools.getByRole('listitem').filter({ hasText: new RegExp(`^${name}\\s*·`) });
    await row.filter({ hasText: 'Применено' }).waitFor();
    assert.equal(await row.count(), 1, `${name} must appear once in the turn.`);
  }
  const usage = turn.getByText(/^Токены\s*·\s*ввод/);
  await usage.waitFor();
  const counts = (await usage.textContent()).match(/^Токены\s*·\s*ввод\s+(\d+)\s*·\s*вывод\s+(\d+)(?:\s*·|\s*$)/);
  assert.ok(counts, 'The turn must display both input and output token counts.');
  const input = Number(counts[1]);
  const output = Number(counts[2]);
  assert.ok(Number.isSafeInteger(input) && Number.isSafeInteger(output) && output > 0);
  return { input, output };
}

async function verifyAnnotation(page) {
  const saved = page.getByRole('list', { name: 'История чата' }).getByRole('region', { name: 'Аннотация браузера' });
  const preview = await require('./open-chip.cjs')(saved);
  await preview.getByText(note, { exact: true }).waitFor();
  await preview.locator('.pp-mark-card img').waitFor();
  await saved.locator('.pp-chip-label').click();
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
  const fixture = await mkdtemp(join(base, 'pi-pa-desktop-control-'));
  const project = join(fixture, 'project');
  const profile = join(fixture, 'profile');
  const requestCounts = { '/fixture': 0, '/second': 0, '/popup': 0, '/download': 0 };
  const server = fixtureServer(requestCounts);
  let app;
  const launch = () => electron.launch({
    executablePath: require('electron'), args: [repo], cwd: repo,
    env: { ...process.env, PIPA_PROFILE_DIR: profile }, timeout: 20_000,
  });

  try {
    await mkdir(project);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;
    app = await launch();
    const page = await require('./russian-window.cjs')(app);
    try {
      await exerciseNativeControl(app, origin);
      assert.equal(requestCounts['/popup'], 0);
      assert.equal(requestCounts['/download'], 1);
    }
    catch (error) {
      console.error(`Local fixture request counts: ${JSON.stringify(requestCounts)}`);
      throw error;
    }
    if (process.argv.includes('--live')) {
      page.setDefaultTimeout(10_000);
      const activity = await exerciseLiveControl(app, page, origin, project);
      await closeApp(app);
      app = undefined;
      app = await launch();
      const reopened = await require('./russian-window.cjs')(app);
      reopened.setDefaultTimeout(10_000);
      await reopened.getByRole('button', { name: /^This is a local test fixture/ }).click();
      await verifyAnnotation(reopened);
      assert.deepEqual(await verifyActivity(historyTurn(reopened, marker)), activity);
      await historyTurn(reopened, queuedMarker).and(reopened.locator('[data-status="cancelled"]')).waitFor();
      console.log('Verified annotation, tool outcomes, token counts and the cancelled queue entry survive an Electron restart.');
    }
  } finally {
    try { await closeApp(app); }
    finally {
      if (server.listening) {
        const closed = once(server, 'close');
        server.close();
        server.closeAllConnections();
        await closed;
      }
      if (dirname(fixture) === base && basename(fixture).startsWith('pi-pa-desktop-control-')) {
        await rm(fixture, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  }
}

if (require.main === module) {
  main().catch((error) => { console.error(error); process.exitCode = 1; });
}
