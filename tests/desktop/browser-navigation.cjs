const assert = require('node:assert/strict');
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
const prefix = 'pi-pa-desktop-browser-navigation-';
const agentName = 'Навигатор локальной проверки';
const prompt = 'PIPA_NAVIGATION_FROM_BLANK';
const reply = 'PIPA_NAVIGATION_PROVED';
const query = 'pi-pa local search';
const typedText = 'поиск Pi · fixture';
const lookupPath = '/lookup?' + new URLSearchParams({ q: query });
const lookupTitle = 'Offline lookup';
const lookupHeading = 'LOCAL_SEARCH_RESULT';
const secondTitle = 'Second fixture tab';
const secondHeading = 'LOCAL_SECOND_TAB';
const fieldLabel = 'Fixture query';
const buttonLabel = 'Apply local query';
const scrollDistance = 480;

async function localServer(handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    async close() {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

function html(response, title, markup) {
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(`<!doctype html><meta charset="utf-8"><title>${title}</title>${markup}`);
}

async function sites() {
  const requested = [];
  const redirected = [];
  let delayedAsset;
  const heldRequests = new Map();
  const secondOrigin = await localServer((request, response) => {
    redirected.push(request.url);
    html(response, 'Unapproved redirect target', '<h1>Unapproved redirect target</h1>');
  });
  try {
    const firstOrigin = await localServer((request, response) => {
      const url = new URL(request.url, 'http://127.0.0.1');
      requested.push(request.url);
      if (url.pathname === '/offsite') {
        response.writeHead(302, { Location: secondOrigin.origin + '/unapproved' }).end();
      } else if (url.pathname === '/history') {
        html(response,'History fixture','<h1>First page</h1><a href="/detail">Details</a>');
      } else if (url.pathname === '/detail') {
        html(response,'Details fixture',`<h1>Second page</h1>
          <button onclick="history.pushState(null,'','#section')">Open section</button>
          <a href="/held-load">Pending</a><a href="/held-background">Background load</a>
          <script src="/slow-detail.js"></script>`);
      } else if (url.pathname === '/slow-detail.js') {
        setTimeout(()=>response.writeHead(200,{'Content-Type':'text/javascript','Cache-Control':'no-store'}).end(''),450);
      } else if (['/held-load','/held-background','/taken-over','/hidden-cancel'].includes(url.pathname)) {
        heldRequests.set(url.pathname, response);
      } else if (url.pathname === '/lookup' && url.searchParams.get('q') === query) {
        html(response, lookupTitle, `<h1>${lookupHeading}</h1><p>${query}</p>
          <script>history.replaceState(null, '', '#results');</script><script src="/delayed-asset"></script>`);
      } else if (url.pathname === '/delayed-asset') {
        delayedAsset = response;
      } else if (url.pathname === '/find') {
        html(response, 'Shared test', `<h1>Проверка поиска</h1>
          <input id="query" aria-label="Поисковый запрос" value="private-value">
          <button id="apply">Применить [1]</button><span id="count">0</span>
          <button>Дубликат</button><button>Дубликат</button>
          <p hidden>private-value</p><p aria-hidden="true">private-value</p>
          ${'<p>Строка для проверки</p>'.repeat(85)}
          <p id="result">Ожидание</p>
          <script>
            document.querySelector('#apply').onclick = () => {
              const counter = document.querySelector('#count');
              counter.textContent = String(Number(counter.textContent) + 1);
              document.querySelector('#result').textContent =
                'Готово ' + counter.textContent + ' · ' + document.querySelector('#query').value;
            };
          </script>${nativeInputWitness('query', 'apply')}`);
      } else if (url.pathname === '/second') {
        html(response, secondTitle, `<style>body { min-height: 1800px; }</style><h1>${secondHeading}</h1>
          <span id="query-label">${fieldLabel}</span><input id="query" aria-labelledby="query-label">
          <button type="button" id="apply">${buttonLabel}</button><output id="count">0</output>
          <label>Language <select>${Array.from({ length: 1800 }, (_, index) => `<option>Language ${index}</option>`).join('')}</select></label>
          <script>document.getElementById('apply').onclick = () => { document.getElementById('count').textContent = '1'; };</script>
          ${nativeInputWitness('query', 'apply')}`);
      } else response.writeHead(404).end();
    });
    return { origin: firstOrigin.origin, requested, redirected, async waitForHeldRequest(path) {
      const deadline = Date.now() + 8_000;
      while (!heldRequests.has(path) && Date.now() < deadline) await delay(20);
      assert.ok(heldRequests.has(path), `The automatic navigation did not request ${path}`);
    }, async checkCancelled(path) {
      const response = heldRequests.get(path);
      assert.ok(response, `Expected a held request for ${path}`);
      if (!response.destroyed) await once(response, 'close', { signal: AbortSignal.timeout(3_000) });
      assert.equal(response.writableEnded, false);
      assert.equal(requested.filter(item => item === path).length, 1, 'An interrupted navigation must not be replayed');
    }, async checkDelayedAsset() {
      assert.ok(delayedAsset, 'The page must request the delayed asset.');
      if (!delayedAsset.destroyed) {
        await once(delayedAsset, 'close', { signal: AbortSignal.timeout(2000) });
      }
      assert.ok(!delayedAsset.writableEnded, 'The Pi snapshot must not depend on receiving the delayed asset.');
    }, async close() {
      await Promise.all([firstOrigin.close(), secondOrigin.close()]);
    } };
  } catch (error) { await secondOrigin.close(); throw error; }
}

async function setupChat(app, page, project) {
  await app.evaluate(({ BrowserWindow, dialog, screen }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    const { width, height } = screen.getPrimaryDisplay().workAreaSize;
    const window = BrowserWindow.getAllWindows()[0];
    // Keep this fixture surface open while the slow-resource test waits. It hides the pane explicitly later.
    window.setMinimizable(false);
    window.setSize(Math.min(width, 1520), Math.min(height, 960));
  }, project);
  await page.getByRole('button', { name: 'Открыть папку', exact: true }).click();
  await page.getByRole('button', { name: 'Новый чат', exact: true }).waitFor();
  await page.getByRole('button',{name:'Новый чат',exact:true}).click();
  await page.getByRole('heading',{name:'Чат 1',exact:true}).waitFor();
  assert.equal(await page.getByRole('region',{name:'Общий браузер',exact:true}).count(),0,'A brand-new generic Work chat has never opened the Browser pane.');
  return page.getByRole('region', { name: 'Общий браузер', exact: true });
}

function tabButton(browser, name, pressed) {
  return browser.getByRole('button', { name, exact: true, pressed });
}

async function assertNoApproval(browser) {
  assert.equal(await browser.getByRole('group', { name: 'Подтверждение действия Pi', exact: true }).count(), 0);
}

async function readNative(app, url) {
  return app.evaluate(({ BrowserWindow }, address) => {
    const window = BrowserWindow.getAllWindows()[0];
    const view = window.contentView.children.find(item =>
      item.webContents && item.webContents !== window.webContents && item.getVisible() && item.webContents.getURL() === address);
    return view?.webContents.executeJavaScript(`(() => ({
      title: document.title, heading: document.querySelector('h1')?.textContent,
      query: document.querySelector('#query')?.value, count: document.querySelector('#count')?.textContent,
      events: window.pipaFixtureInputEvents ?? [], scrollY: window.scrollY,
    }))()`);
  }, url);
}

async function nativePage(app, url, title, ready = () => true) {
  const until = Date.now() + 8_000;
  do {
    const info = await readNative(app, url);
    if (info?.title === title && ready(info)) return info;
    await delay(20);
  } while (Date.now() < until);
  assert.fail('The selected native tab did not load ' + url);
}

function traceInitialLookup(app) {
  return app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    const view = window?.contentView.children.find(item =>
      item.webContents && item.webContents !== window.webContents && item.getVisible());
    const contents = view?.webContents;
    if (!contents || contents.isDestroyed()) return;
    const start = performance.now();
    const events = [];
    globalThis.pipaInitialLookupTrace = events;
    const record = (event) => {
      if (events.length === 24) events.shift();
      events.push({ event, ms: Math.round(performance.now() - start),
        windowVisible: !window.isDestroyed() && window.isVisible(), minimized: !window.isDestroyed() && window.isMinimized(),
        focused: !window.isDestroyed() && window.isFocused(), viewVisible: !contents.isDestroyed() && view.getVisible(),
        mainFrameLoading: contents.isDestroyed() ? null : contents.isLoadingMainFrame() });
    };
    const navigation = ['did-start-navigation', 'did-start-loading', 'did-navigate', 'did-navigate-in-page',
      'dom-ready', 'did-finish-load', 'did-stop-loading', 'did-fail-load']
      .map(event => [event, () => record(event)]);
    const visibility = ['show', 'hide', 'minimize', 'restore', 'focus', 'blur'].map(event => [event, () => record(event)]);
    for (const [event, handler] of navigation) contents.on(event, handler);
    for (const [event, handler] of visibility) window.on(event, handler);
    function stop() {
      for (const [event, handler] of navigation) contents.off(event, handler);
      for (const [event, handler] of visibility) window.off(event, handler);
    }
    setTimeout(stop, 16_000).unref();
    record('before-navigation');
  }).catch(() => undefined);
}

async function moveHostDuringNextSnapshot(app, page, url) {
  const [chat] = await page.evaluate(async () => (await window.piPa.request({ type: 'snapshot' })).conversations);
  await app.evaluate(({ BrowserWindow }, { url, projectId, conversationId }) => {
    const window = BrowserWindow.getAllWindows()[0];
    const view = window.contentView.children.find(item =>
      item.webContents && item.webContents !== window.webContents && item.getVisible() && item.webContents.getURL() === url);
    if (!view) throw new Error('Expected the active native tab before moving the browser host.');
    const contents = view.webContents;
    const execute = contents.executeJavaScriptInIsolatedWorld;
    contents.executeJavaScriptInIsolatedWorld = async function (...args) {
      contents.executeJavaScriptInIsolatedWorld = execute;
      const result = await execute.apply(this, args);
      const original = view.getBounds();
      const layout = { type: 'layout', projectId, conversationId, canControl: true,
        bounds: { ...original, y: original.y + 2, height: original.height - 2 } };
      await window.webContents.executeJavaScript(`window.piPa.browser(${JSON.stringify(layout)})`);
      if (view.getBounds().y === original.y) throw new Error('Browser host did not move during the snapshot.');
      await window.webContents.executeJavaScript(`window.piPa.browser(${JSON.stringify({ ...layout, bounds: original })})`);
      return result;
    };
  }, { url, projectId: chat.projectId, conversationId: chat.id });
}

function scoped({ tabId, documentId }) {
  assert.equal(typeof tabId, 'string');
  assert.equal(typeof documentId, 'string');
  return { tabId, documentId };
}

function element(snapshot, name) {
  const ref = snapshot.items.find(item => item.name === name)?.ref;
  assert.ok(snapshot.snapshotId && ref, `Missing live element ref for ${name}`);
  return { ...scoped(snapshot), snapshotId: snapshot.snapshotId, ref };
}

async function conversation(page, fixture, input = prompt, output = reply) {
  let callIndex = fixture.count + 1;
  await page.getByRole('textbox', { name: 'Сообщение для Pi', exact: true }).fill(input);
  await page.getByRole('button', { name: 'Отправить', exact: true }).click();
  const promptBody = page.getByText(input, { exact: true }).and(page.locator('.message-user .message-body'));
  const turn = page.getByRole('list', { name: 'История чата', exact: true }).locator('.turn').filter({ has: promptBody });
  await turn.and(page.locator('[data-status=running]')).waitFor();
  let call = await fixture.waitFor(callIndex);
  const users = call.users;
  assert.equal(users.at(-1), input);
  return {
    system: call.context.filter(item => item.role === 'system').map(item => item.text).join('\n'),
    async tool(name, args, beforeResult) {
      call.toolCall('call_r05_' + callIndex, name, args);
      await beforeResult?.();
      call = await fixture.waitFor(++callIndex);
      assert.deepEqual(call.users, users, `${name} must return into the same active Pi turn`);
      const message = call.context.findLast(item => item.role === 'tool');
      assert.ok(message, `Missing result for ${name}`);
      try { return JSON.parse(message.text); }
      catch { return { error: message.text }; }
    },
    async finish() {
      call.reply(output);
      await turn.and(page.locator('[data-status=succeeded]')).waitFor();
      await page.getByRole('list', { name: 'История чата', exact: true }).getByText(output, { exact: true }).waitFor();
    },
  };
}

async function snapshot(chat) {
  const active=await chat.tool('browser_tabs',{});
  if(active.kind!=='tabs')return active;
  return chat.tool('browser_snapshot', scoped(active));
}

function outcome(result, expected) {
  assert.equal(result.kind, 'input', JSON.stringify(result));
  assert.equal(result.outcome, expected, JSON.stringify(result));
}

async function exerciseHistory(app,page,project,fixture,site) {
  const browser=await setupChat(app,page,project);
  const chat=await conversation(page,fixture);
  const tabs=()=>chat.tool('browser_tabs',{});
  const blank=await tabs();
  assert.equal(blank.loading,false);
  assert.equal(blank.canGoBack,false);
  for(const name of ['back','forward','stop','reload']){
    outcome(await chat.tool('browser_'+name,scoped(blank)),'rejected');
  }
  const url=site.origin+'/history';
  const shared=await chat.tool('browser_navigate',{...scoped(blank),url});
  outcome(shared,'applied');
  let sharedEnd;
  for(const mode of ['shared','headless']){
    const frame=mode==='headless'?await chat.tool('browser_headless',{url}):null;
    let target=scoped(frame??shared.nextTarget);
    async function read(heading) {
      const snap=await chat.tool('browser_snapshot',target);
      assert.ok(snap.items?.some(row=>row.name===heading),JSON.stringify(snap));
      return snap;
    }
    async function move(kind,extra={}) {
      const result=await chat.tool('browser_'+kind,{...target,...extra});
      outcome(result,'applied');
      assert.equal(result.nextTarget.tabId,target.tabId);
      assert.notEqual(result.nextTarget.documentId,target.documentId);
      target=result.nextTarget;
    }
    const first=await read('First page');
    outcome(await chat.tool('browser_click',element(first,'Details')),'applied');
    if(!frame)await nativePage(app,site.origin+'/detail','Details fixture');
    const detail=frame?await chat.tool('browser_headless',{pageId:frame.pageId}):await tabs();
    assert.equal(detail.tabId,target.tabId);
    assert.notEqual(detail.documentId,target.documentId);
    if(!frame)assert.equal(detail.canGoBack,true);
    target=scoped(detail);
    await read('Second page');
    await move('back');
    await read('First page');
    if(!frame)assert.equal((await tabs()).canGoForward,true);
    await move('forward');
    const second=await read('Second page');
    const before=site.requested.filter(path=>path==='/detail').length;
    const prior=target;
    await move('reload',{ignoreCache:true});
    await read('Second page');
    outcome(await chat.tool('browser_reload',prior),'stale_ref');
    outcome(await chat.tool('browser_click',element(second,'Open section')),'stale_ref');
    assert.equal(site.requested.filter(path=>path==='/detail').length,before+1);
    if(frame){
      const pending=await read('Second page');
      outcome(await chat.tool('browser_click',element(pending,'Background load')),'applied');
      await site.waitForHeldRequest('/held-background');
      await move('stop');
      await site.checkCancelled('/held-background');
      await read('Second page');
      const preview=await chat.tool('browser_headless',{pageId:frame.pageId});
      assert.deepEqual(scoped(preview),target);
      assert.deepEqual(scoped(await tabs()),sharedEnd);
    }else{
      const section=await read('Second page');
      outcome(await chat.tool('browser_click',element(section,'Open section')),'applied');
      await nativePage(app,site.origin+'/detail#section','Details fixture');
      target=scoped(await tabs());
      await move('back');
      await nativePage(app,site.origin+'/detail','Details fixture');
      await move('forward');
      await nativePage(app,site.origin+'/detail#section','Details fixture');
      const pending=await read('Second page');
      outcome(await chat.tool('browser_click',element(pending,'Pending')),'applied');
      await site.waitForHeldRequest('/held-load');
      const loading=await tabs();
      assert.equal(loading.loading,true);
      target=scoped(loading);
      await move('stop');
      await site.checkCancelled('/held-load');
      assert.equal((await tabs()).loading,false);
      await read('Second page');
      outcome(await chat.tool('browser_stop',target),'rejected');
      const resumed=await chat.tool('browser_navigate',{...target,url});
      outcome(resumed,'applied');
      target=resumed.nextTarget;
      await read('First page');
      sharedEnd=target;
    }
    console.log('PASS '+mode+' history, reload, stale refs, stop without replay and page identity');
  }
  await browser.waitFor();
  await chat.finish();
}

async function exerciseFind(app, page, project, fixture, site) {
  const browser = await setupChat(app, page, project);
  const url = site.origin + '/find';
  const first = await conversation(page, fixture);
  assert.match(first.system, /user can browse alongside you.*userRevision.*browser_tabs/);
  const blank = scoped(await first.tool('browser_tabs', {}));
  const opened = await first.tool('browser_navigate', { ...blank, url });
  outcome(opened, 'applied');
  const target = opened.nextTarget;
  assert.equal(target.tabId, blank.tabId);
  assert.notEqual(target.documentId, blank.documentId);
  await tabButton(browser, 'Shared test', true).waitFor();
  const find = (text) => first.tool('browser_find', { ...target, text });
  const full = await first.tool('browser_snapshot', target);
  assert.equal(full.truncated, true);
  assert.ok(!full.items.some(item => item.name === 'Ожидание'));
  assert.match((await first.tool('browser_find', { ...blank, text: 'Ожидание' })).error, /недоступна/);
  const tail = await find('ожидание');
  assert.deepEqual(tail.items, [{ role: 'text', name: 'Ожидание' }]);
  assert.equal(tail.truncated, false);
  assert.deepEqual((await find('private-value')).items, []);
  const repeated = await find('строка');
  assert.equal(repeated.truncated, true);
  assert.equal(repeated.items.length, 72);
  const duplicates = await find('дубликат');
  assert.deepEqual(duplicates.items, Array(2).fill({ role: 'button', name: 'Дубликат' }));
  assert.equal(duplicates.truncated, false);
  const field = await find('поисковый');
  outcome(await first.tool('browser_fill', { ...element(field, 'Поисковый запрос'), text: typedText }), 'applied');
  const before = await find('[1]');
  assert.equal(before.items.length, 1);
  const stale = element(before, 'Применить [1]');
  assert.equal(before.userRevision, 0, 'Pi navigation and input are not user activity');
  await browser.getByText('Pi читает страницу', { exact: true }).waitFor();
  await manualKey(app, url);
  outcome(await first.tool('browser_click', stale), 'stale_ref');
  const shared = await find('[1]');
  assert.ok(shared.userRevision > before.userRevision);
  const button = element(shared, 'Применить [1]');
  outcome(await first.tool('browser_click', button), 'applied');
  await browser.getByText('Pi выполняет действие', { exact: true }).waitFor();
  const native = await nativePage(app, url, 'Shared test', state => state.count === '1');
  assert.equal(native.query, typedText);
  assert.equal(native.events.filter(event => event.type === 'click' && event.target === 'button' && event.trusted).length, 1);
  const verified = await find('готово');
  assert.equal(verified.userRevision, shared.userRevision);
  assert.deepEqual(verified.items, [{ role: 'text', name: 'Готово 1 · ' + typedText }]);
  const foreign = element(await find('[1]'), 'Применить [1]');
  await first.finish();

  await page.getByRole('button', { name: 'Новый чат', exact: true }).click();
  await page.getByRole('heading', { name: 'Чат 2', exact: true }).waitFor();
  const second = await conversation(page, fixture, 'PIPA_ISOLATION', 'PIPA_ISOLATION_OK');
  const current = await second.tool('browser_tabs', {});
  assert.equal(current.userRevision, 0);
  assert.notEqual(current.tabId, target.tabId);
  assert.deepEqual(current.tabs.map(tab => tab.id), [current.tabId]);
  assert.equal((await second.tool('browser_snapshot', scoped(current))).empty, true);
  const own = await second.tool('browser_navigate', { ...scoped(current), url: site.origin + '/second' });
  outcome(own, 'applied');
  const ownPage = await second.tool('browser_snapshot', own.nextTarget);
  element(ownPage, buttonLabel);
  assert.match((await second.tool('browser_find', { ...target, text: 'готово' })).error, /недоступна/);
  assert.match((await second.tool('browser_snapshot', target)).error, /недоступна/);
  outcome(await second.tool('browser_click', foreign), 'stale_ref');
  outcome(await second.tool('browser_close_tab', { ...own.nextTarget, targetTabId: target.tabId }), 'stale_ref');
  await second.finish();

  await page.getByRole('button', { name: prompt, exact: true }).click();
  await tabButton(browser, 'Shared test', true).waitFor();
  assert.equal((await nativePage(app, url, 'Shared test')).count, '1');
  await browser.getByText('Общая вкладка с Pi', { exact: true }).waitFor();
  assert.equal(site.requested.filter(path => path === '/find').length, 1);
}

async function exercise(app, page, project, fixture, site) {
  const browser = await setupChat(app, page, project);
  const lookup = site.origin + lookupPath;
  const lookupWithFragment = lookup + '#results';
  const second = site.origin + '/second';
  const address = browser.getByRole('textbox', { name: 'Адрес браузера', exact: true });
  const chat=await conversation(page,fixture);
  const blank = await chat.tool('browser_tabs', {});
  const empty=await chat.tool('browser_snapshot',scoped(blank));
  assert.equal(empty.kind,'snapshot',JSON.stringify(empty));
  assert.equal(empty.empty,true);
  assert.deepEqual(empty.items,[]);
  assert.equal(empty.snapshotId,undefined);
  await browser.waitFor();
  assert.equal(await address.inputValue(),'');
  assert.equal(blank.kind, 'tabs', JSON.stringify(blank));
  assert.equal(blank.tabs.length, 1);
  assert.equal(blank.tabs[0].id, blank.tabId);
  assert.equal(blank.tabId,empty.tabId);assert.equal(blank.documentId,empty.documentId);
  outcome(await chat.tool('browser_navigate', { ...scoped(blank), url: 'file:///browser-fixture-disabled.html' }), 'rejected');
  assert.equal(await address.inputValue(), '');
  assert.deepEqual(site.requested, []);

  await traceInitialLookup(app);
  const firstNavigation = await chat.tool('browser_navigate', { ...scoped(blank), url: lookup });
  if (firstNavigation.outcome !== 'applied') {
    const native = await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      const views = window.contentView.children.filter(item => item.webContents && item.webContents !== window.webContents).map(item => ({
        url: item.webContents.getURL(), title: item.webContents.getTitle(), visible: item.getVisible(), loading: item.webContents.isLoadingMainFrame(),
      }));
      return { views, windowVisible: window.isVisible(), minimized: window.isMinimized(), trace: globalThis.pipaInitialLookupTrace ?? [] };
    });
    assert.fail(`Automatic navigation result ${JSON.stringify(firstNavigation)}; ${JSON.stringify({ native, requested: site.requested,
      address: await address.inputValue(), alert: await browser.getByRole('alert').allTextContents() })}`);
  }
  outcome(firstNavigation, 'applied');
  await tabButton(browser, lookupTitle, true).waitFor();
  assert.equal((await nativePage(app, lookupWithFragment, lookupTitle)).heading, lookupHeading);
  assert.equal(site.requested.filter(path => path === lookupPath).length, 1, 'The exact query should load once');
  await assertNoApproval(browser);
  assert.ok(firstNavigation.nextTarget);
  const loaded = await chat.tool('browser_snapshot', firstNavigation.nextTarget);
  assert.equal(loaded.kind, 'snapshot', JSON.stringify(loaded));
  assert.equal(loaded.title, lookupTitle);
  assert.equal(loaded.url, site.origin + '/lookup');
  assert.ok(loaded.items.some(item => item.name === lookupHeading));
  assert.equal(loaded.tabId, blank.tabId);
  assert.notEqual(loaded.documentId, blank.documentId);
  await site.checkDelayedAsset();
  outcome(await chat.tool('browser_navigate', { ...scoped(blank), url: site.origin + '/stale' }), 'stale_ref');
  assert.ok(!site.requested.includes('/stale'));

  const firstTabs = await chat.tool('browser_tabs', {});
  assert.equal(await tabButton(browser, lookupTitle, true).count(), 1);
  assert.equal(await tabButton(browser, secondTitle).count(), 0);
  outcome(await chat.tool('browser_new_tab', { ...scoped(firstTabs), url: second }), 'applied');
  await tabButton(browser, secondTitle, true).waitFor();
  assert.equal((await nativePage(app, second, secondTitle)).heading, secondHeading);
  const both = await chat.tool('browser_tabs', {});
  assert.deepEqual(both.tabs.map(tab => tab.title), [lookupTitle, secondTitle]);
  const secondTabId = both.tabs[1].id;
  assert.equal(both.tabId, secondTabId);
  assert.notEqual(secondTabId, blank.tabId);

  outcome(await chat.tool('browser_select_tab', { ...scoped(both), targetTabId: blank.tabId }), 'applied');
  await tabButton(browser, lookupTitle, true).waitFor();
  const selected = await chat.tool('browser_tabs', {});
  assert.equal(selected.tabId, blank.tabId);
  const revoked = await chat.tool('browser_navigate', { ...scoped(selected), url: site.origin + '/taken-over' }, async () => {
    await site.waitForHeldRequest('/taken-over');
    await tabButton(browser, secondTitle, false).click();
    await tabButton(browser, secondTitle, true).waitFor();
  });
  outcome(revoked, 'unknown');
  await site.checkCancelled('/taken-over');

  const manualTabs = await chat.tool('browser_tabs', {});
  assert.equal(manualTabs.tabId, secondTabId);
  assert.ok(manualTabs.userRevision > selected.userRevision);
  const manual = await snapshot(chat);
  assert.equal(manual.kind, 'snapshot', JSON.stringify(manual));
  assert.equal(manual.tabId, secondTabId);
  assert.ok(manual.items.some(item => item.name === secondHeading));
  const oldRef = element(manual, fieldLabel);
  await manualKey(app, second);
  outcome(await chat.tool('browser_fill', { ...oldRef, text: typedText }), 'stale_ref');
  outcome(await chat.tool('browser_press', { ...oldRef, key: 'Enter' }), 'stale_ref');
  const paused = await nativePage(app, second, secondTitle);
  assert.equal(paused.query, '');
  assert.equal(paused.scrollY, 0);
  assert.ok(paused.events.every(event => event.type !== 'wheel' && event.key !== 'Enter'));
  const controlled = await snapshot(chat);
  assert.ok(controlled.userRevision > manualTabs.userRevision);
  outcome(await chat.tool('browser_fill', { ...element(controlled, fieldLabel), text: typedText }), 'applied');
  const filled = await nativePage(app, second, secondTitle, info => info.query === typedText);
  assert.equal(filled.count, '0');
  assert.ok(filled.events.some(event => event.type === 'input' && event.target === 'field' && event.trusted && event.focused));

  const forKey = await snapshot(chat);
  outcome(await chat.tool('browser_press', { ...element(forKey, fieldLabel), key: 'Enter' }), 'applied');
  const pressed = await nativePage(app, second, secondTitle, info => info.events.some(event => event.type === 'keyup' && event.key === 'Enter'));
  assert.deepEqual(pressed.events.filter(event => event.key === 'Enter').map(({ type, target, trusted, focused }) =>
    [type, target, trusted, focused]), [['keydown', 'field', true, true], ['keyup', 'field', true, true]]);

  const refreshed = await snapshot(chat);
  outcome(await chat.tool('browser_click', element(refreshed, buttonLabel)), 'applied');
  const clicked = await nativePage(app, second, secondTitle, info => info.count === '1');
  assert.deepEqual(clicked.events.filter(event => event.target === 'button' && ['mousedown', 'mouseup', 'click'].includes(event.type))
    .map(({ type, trusted }) => [type, trusted]), [['mousedown', true], ['mouseup', true], ['click', true]]);

  const forScroll = await chat.tool('browser_tabs', {});
  outcome(await chat.tool('browser_scroll', { ...scoped(forScroll), deltaY: scrollDistance }), 'applied');
  const scrolled = await nativePage(app, second, secondTitle, info => info.scrollY > 0);
  const wheel = scrolled.events.filter(event => event.type === 'wheel');
  assert.equal(wheel.length, 1);
  assert.equal(wheel[0].trusted, true);
  assert.ok(wheel[0].deltaY > 0);
  await assertNoApproval(browser);

  const resumed = await chat.tool('browser_tabs', {});
  outcome(await chat.tool('browser_select_tab', { ...scoped(resumed), targetTabId: blank.tabId }), 'applied');
  await tabButton(browser, lookupTitle, true).waitFor();
  const back = await chat.tool('browser_tabs', {});
  assert.equal(await tabButton(browser, secondTitle, false).count(), 1);
  outcome(await chat.tool('browser_close_tab', { ...scoped(back), targetTabId: secondTabId }), 'applied');
  await tabButton(browser, secondTitle).waitFor({ state: 'detached' });
  const remaining = await chat.tool('browser_tabs', {});
  assert.deepEqual(remaining.tabs.map(tab => tab.id), [blank.tabId]);
  assert.equal(remaining.tabId, blank.tabId);

  outcome(await chat.tool('browser_new_tab', { ...scoped(remaining), url: second }), 'applied');
  await tabButton(browser, secondTitle, true).waitFor();
  const reopened = await chat.tool('browser_tabs', {});
  assert.notEqual(reopened.tabId, secondTabId);
  assert.equal(await tabButton(browser, secondTitle, true).count(), 1);
  outcome(await chat.tool('browser_close_tab', { ...scoped(reopened), targetTabId: reopened.tabId }), 'applied');
  await tabButton(browser, secondTitle).waitFor({ state: 'detached' });
  await tabButton(browser, lookupTitle, true).waitFor();
  assert.equal((await nativePage(app, lookupWithFragment, lookupTitle)).heading, lookupHeading);
  const sibling = await chat.tool('browser_tabs', {});
  assert.deepEqual(sibling.tabs.map(tab => tab.id), [blank.tabId]);
  await moveHostDuringNextSnapshot(app, page, lookupWithFragment);
  const restored = await snapshot(chat);
  assert.equal(restored.kind, 'snapshot', JSON.stringify(restored));
  assert.ok(restored.items.some(item => item.name === lookupHeading));
  assert.ok(restored.items.every(item => item.ref === undefined));

  const offsite = site.origin + '/offsite';
  assert.ok(!site.requested.includes('/offsite'));
  outcome(await chat.tool('browser_navigate', { ...scoped(sibling), url: offsite }), 'unknown');
  assert.equal(site.requested.filter(path => path === '/offsite').length, 1);
  assert.deepEqual(site.redirected, [], 'An unapproved different-origin destination must never receive a request');
  const afterRedirect = await snapshot(chat);
  assert.equal(typeof afterRedirect.error, 'string', JSON.stringify(afterRedirect));
  await chat.finish();
  await exerciseVisibility(app, page, fixture, site, browser, address, second);
}

async function exerciseVisibility(app, page, fixture, site, browser, address, second) {
  await address.fill(second);
  await address.press('Enter');
  await tabButton(browser, secondTitle, true).waitFor();
  await nativePage(app, second, secondTitle);
  await browser.getByRole('button', { name: 'Обновить страницу', exact: true }).waitFor();
  const chat = await conversation(page, fixture, 'PIPA_NAVIGATION_SECOND_TURN', 'PIPA_VISIBLE_BROWSER_REATTACHED');
  const previous = await snapshot(chat);
  const priorRef = element(previous, fieldLabel);
  const before = await chat.tool('browser_tabs', {});
  const context = page.getByRole('group', { name: 'Боковые панели', exact: true }).getByRole('button', { name: 'Контекст', exact: true });
  const revoked = await chat.tool('browser_navigate', { ...scoped(before), url: site.origin + '/hidden-cancel' }, async () => {
    await site.waitForHeldRequest('/hidden-cancel');
    await context.click();
    await browser.waitFor({ state: 'hidden' });
  });
  outcome(revoked, 'unknown');
  await site.checkCancelled('/hidden-cancel');
  assert.equal(typeof (await chat.tool('browser_tabs', {})).error, 'string');
  assert.equal(typeof (await snapshot(chat)).error, 'string');
  outcome(await chat.tool('browser_scroll', { ...scoped(before), deltaY: scrollDistance }), 'rejected');

  await context.click();
  await tabButton(browser, secondTitle, true).waitFor();
  await nativePage(app, second, secondTitle);
  const after = await snapshot(chat);
  assert.equal(after.kind, 'snapshot', JSON.stringify(after));
  assert.ok(after.items.some(item => item.name === secondHeading));
  element(after, fieldLabel);
  const tabs = await chat.tool('browser_tabs', {});
  assert.equal(tabs.tabId, before.tabId);
  outcome(await chat.tool('browser_fill', { ...priorRef, text: typedText }), 'stale_ref');
  await assertNoApproval(browser);
  assert.equal((await nativePage(app, second, secondTitle)).query, '');
  await chat.finish();

  await page.getByRole('button', { name: 'Новый чат', exact: true }).click();
  await page.getByRole('heading', { name: 'Чат 2', exact: true }).waitFor();
  await browser.getByRole('textbox',{name:'Адрес браузера',exact:true}).waitFor();
  assert.equal(await browser.getByRole('textbox',{name:'Адрес браузера',exact:true}).inputValue(),'');
  await page.locator('.pipa-mode-chooser > summary').click();
  await page.getByRole('button',{name:'Ask',exact:true}).click();
  await page.getByRole('button',{name:'Ask',exact:true,pressed:true}).waitFor();
  const disabled = await conversation(page, fixture, 'PIPA_BROWSER_DISABLED', 'PIPA_BROWSER_NOT_AVAILABLE');
  assert.match((await disabled.tool('browser_find', { ...scoped(tabs), text: 'test' })).error, /Tool browser_find not found/);
  assert.match((await disabled.tool('browser_snapshot', scoped(tabs))).error, /Tool browser_snapshot not found/);
  assert.match((await disabled.tool('browser_tabs', {})).error, /Tool browser_tabs not found/);
  await disabled.finish();
}

async function closeApp(app) {
  if (!app) return;
  const child = app.process();
  const signal = AbortSignal.timeout(20_000);
  try { await Promise.race([app.close(), once(signal, 'abort').then(() => { throw new Error('Electron quit timed out.'); })]); }
  finally { if (child.exitCode === null && child.signalCode === null) child.kill(); }
}

async function main() {
  assert.equal(process.platform, 'win32', 'This fixture exercises the Windows Electron browser.');
  const [option, packagePath, ...unexpected] = process.argv.slice(2);
  assert.ok(option === undefined || (['--r12','--history'].includes(option) && !packagePath) ||
    (option === '--distribution' && packagePath && unexpected.length === 0),
    'Usage: node tests/desktop/browser-navigation.cjs [--r12 | --history | --distribution <package-outside-source-tree>]');
  const distribution = packagePath ? await realpath(resolve(packagePath)) : undefined;
  if (distribution) {
    const fromSource = relative(await realpath(repo), distribution);
    assert.ok(isAbsolute(fromSource) || fromSource.startsWith('..' + sep), 'Use a package outside the source tree.');
  }
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, prefix));
  const project = join(root, 'Offline browser project');
  const profile = join(root, 'profile');
  let site;
  let fixture;
  let app;
  let failure;
  try {
    await mkdir(project);
    site = await sites();
    fixture = await createPiFixture(root, { compaction: { enabled: false } });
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
      const installed = await app.evaluate(({ app }) => ({ executable: process.execPath, root: app.getAppPath(),
        path: Object.entries(process.env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] }));
      assert.equal(await realpath(installed.executable), await realpath(executablePath));
      assert.equal(await realpath(installed.root), await realpath(join(distribution, 'resources', 'app')));
      assert.equal(installed.path, env.PATH);
    }
    const page = await app.firstWindow();
    page.setDefaultTimeout(12_000);
    if (option === '--history') {
      await exerciseHistory(app,page,project,fixture,site);
      return;
    }
    if (option === '--r12') {
      await exerciseFind(app, page, project, fixture, site);
      console.log('Electron + Pi SDK verified filtered snapshots, single click, shared result, and Work chat isolation.');
      return;
    }
    await exercise(app, page, project, fixture, site);
    console.log('Electron verified native click, focused text, Enter, wheel, shared browsing, cancellation and hidden chat boundaries.');
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try { await closeApp(app); }
    finally {
      await Promise.allSettled([fixture?.close(), site?.close()]);
      const target = await realpath(root);
      assert.equal(dirname(target), base);
      assert.ok(relative(base, target).startsWith(prefix));
      try { await rm(target, { force: true, recursive: true, maxRetries: 3 }); }
      catch (error) {
        if (!failure) throw error;
        console.error('Could not remove the temporary browser navigation profile.', error.code);
      }
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
