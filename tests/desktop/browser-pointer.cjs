const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdir, mkdtemp, realpath, rm } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { basename, dirname, isAbsolute, join, relative, resolve, sep } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { _electron: electron } = require('playwright-core');
const { createPiFixture } = require('../../spikes/pi/r04.cjs');
const { manualKey } = require('./native-input-fixture.cjs');

const repo = resolve(__dirname, '../..');
const prefix = 'pi-pa-browser-pointer-';
const title = 'pi-pa pointer canvas';
const agentName = 'Агент для холста';
const prompt = 'PIPA_POINTER_CANVAS';
const answer = 'PIPA_POINTER_DONE';
const initialPixel = [255, 255, 255, 255];
const paintedPixel = [20, 90, 205, 255];
const fixturePage = `<!doctype html><meta charset="utf-8"><title>${title}</title>
  <style>body{margin:12px;background:#ededed}canvas{display:block;touch-action:none}</style>
  <canvas id="sheet" width="160" height="120" aria-label="Drawing area"></canvas>
  <script>
    const sheet = document.querySelector('#sheet');
    const ctx = sheet.getContext('2d', { willReadFrequently: true });
    const events = [];
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, sheet.width, sheet.height);
    ctx.fillStyle = ctx.strokeStyle = '#145acd';
    ctx.lineWidth = 8;
    ctx.lineCap = 'round';
    let previous = null;
    function point(event) {
      const { left, top } = sheet.getBoundingClientRect();
      return { x: event.clientX - left, y: event.clientY - top };
    }
    for (const type of ['pointerdown', 'pointermove', 'pointerup', 'mousedown', 'mousemove', 'mouseup']) {
      sheet.addEventListener(type, event => {
        const { x, y } = point(event);
        events.push({ type, trusted: event.isTrusted, buttons: event.buttons, x, y });
      });
    }
    sheet.addEventListener('pointerdown', event => {
      if (event.button !== 0) return;
      previous = point(event);
      ctx.fillRect(previous.x - 4, previous.y - 4, 8, 8);
    });
    sheet.addEventListener('pointermove', event => {
      if (!(event.buttons & 1) || !previous) return;
      const next = point(event);
      ctx.beginPath();
      ctx.moveTo(previous.x, previous.y);
      ctx.lineTo(next.x, next.y);
      ctx.stroke();
      previous = next;
    });
    sheet.addEventListener('pointerup', () => { previous = null; });
    window.pipaPointerFixture = () => {
      const { left, top } = sheet.getBoundingClientRect();
      return {
        left, top, width: innerWidth, height: innerHeight, events,
        clickPixel: Array.from(ctx.getImageData(24, 22, 1, 1).data),
        dragPixel: Array.from(ctx.getImageData(64, 69, 1, 1).data),
        drawing: previous !== null,
      };
    };
  </script>`;

async function localCanvas() {
  const server = createServer((_request, reply) => {
    reply.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(fixturePage);
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  return {
    url: `http://127.0.0.1:${server.address().port}/canvas`,
    async close() {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

async function setupChat(app, page, project, url) {
  await app.evaluate(({ BrowserWindow, dialog, screen }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    const { width, height } = screen.getPrimaryDisplay().workAreaSize;
    BrowserWindow.getAllWindows()[0].setSize(Math.min(width, 1520), Math.min(height, 960));
  }, project);
  await page.getByRole('button', { name: 'Открыть папку', exact: true }).click();
  await page.getByRole('navigation', { name: 'Разделы приложения' }).getByRole('button', { name: 'Агенты' }).click();
  await page.getByRole('button', { name: 'Создать агента', exact: true }).click();
  await page.getByRole('textbox', { name: 'Имя агента', exact: true }).fill(agentName);
  await page.getByRole('checkbox', { name: 'Просмотр общей вкладки', exact: true }).check();
  await page.getByRole('checkbox', { name: 'Управляемый ввод Pi', exact: true }).check();
  await page.getByRole('button', { name: 'Сохранить черновик', exact: true }).click();
  await page.getByText('Черновик сохранён.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Опубликовать ревизию', exact: true }).click();
  await page.getByText('Ревизия v1 опубликована.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Чат с агентом', exact: true }).click();
  const picker = page.getByRole('dialog', { name: 'Новый чат с агентом', exact: true });
  await picker.getByLabel('Ревизия для чата').selectOption({ label: `${agentName} · v1` });
  await picker.getByRole('button', { name: 'Создать чат', exact: true }).click();
  await page.getByRole('heading', { name: 'Чат 1', exact: true }).waitFor();
  await page.getByRole('group', { name: 'Инструменты контекста', exact: true }).getByRole('button', { name: 'Браузер', exact: true }).click();
  const browser = page.getByRole('region', { name: 'Общий браузер', exact: true });
  const address = browser.getByRole('textbox', { name: 'Адрес браузера', exact: true });
  await address.fill(url);
  await address.press('Enter');
  await browser.getByRole('button', { name: title, exact: true, pressed: true }).waitFor();
  await browser.getByRole('button', { name: 'Обновить страницу', exact: true }).waitFor();
  return browser;
}

async function nativeCanvas(app, url) {
  const end = Date.now() + 8_000;
  do {
    const state = await app.evaluate(({ BrowserWindow }, address) => {
      const window = BrowserWindow.getAllWindows()[0];
      const view = window.contentView.children.find(item =>
        item.webContents && item.webContents !== window.webContents && item.getVisible() && item.webContents.getURL() === address);
      return view?.webContents.executeJavaScript('window.pipaPointerFixture?.()');
    }, url);
    if (state) return state;
    await delay(25);
  } while (Date.now() < end);
  assert.fail('The fixture canvas is not in the visible native tab.');
}

async function startTurn(page, fixture) {
  await page.getByRole('textbox', { name: 'Сообщение для Pi', exact: true }).fill(prompt);
  await page.getByRole('button', { name: 'Отправить', exact: true }).click();
  const input = page.getByText(prompt, { exact: true }).and(page.locator('.message-user .message-body'));
  const turn = page.getByRole('list', { name: 'История чата', exact: true }).locator('.turn').filter({ has: input });
  await turn.and(page.locator('[data-status=running]')).waitFor();
  let callIndex = 1;
  let call = await fixture.waitFor(callIndex);
  assert.deepEqual(call.users, [prompt]);
  return {
    async tool(name, args) {
      call.toolCall('call_pointer_' + callIndex, name, args);
      call = await fixture.waitFor(++callIndex);
      assert.deepEqual(call.users,[prompt,...call.imageUrls.map(()=>'Attached image(s) from tool result:')]);
      if(name==='browser_screenshot')assert.ok(call.imageUrls.at(-1)?.startsWith('data:image/png;base64,'));
      const message = call.context.findLast(item => item.role === 'tool');
      assert.ok(message, `Missing ${name} result in the real Pi turn.`);
      return {result:JSON.parse(message.text)};
    },
    async readCapture(id) {
      return Buffer.from(await page.evaluate(async id=>{
        const snapshot=await window.piPa.request({type:'snapshot'});
        const capture=snapshot.turns.flatMap(item=>item.feed??[]).find(item=>item.kind==='capture'&&item.capture.id===id)?.capture;
        if(!capture)throw Error('Capture missing from Core feed');
        const {projectId,conversationId,turnId}=capture;
        const result=await window.piPa.readBrowserCapture({id,projectId,conversationId,turnId});
        return Array.from(result.bytes);
      },id));
    },
    async finish() {
      call.reply(answer);
      await turn.and(page.locator('[data-status=succeeded]')).waitFor();
      await page.getByRole('list', { name: 'История чата', exact: true }).getByText(answer, { exact: true }).waitFor();
    },
  };
}

async function screenshot(chat) {
  const {result:active}=await chat.tool('browser_tabs',{});
  assert.equal(active.kind,'tabs');
  const {result}=await chat.tool('browser_screenshot',{tabId:active.tabId,documentId:active.documentId});
  const { kind, tabId, documentId, screenshotId, width, height } = result;
  assert.equal(kind, 'screenshot');
  for (const id of [tabId, documentId, screenshotId]) assert.match(id, /^[a-f0-9-]{36}$/i);
  assert.ok(Number.isInteger(width) && width > 0 && Number.isInteger(height) && height > 0);
  assert.equal(result.captureId,screenshotId);
  const png=await chat.readCapture(result.captureId);
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(png.readUInt32BE(16), width);
  assert.equal(png.readUInt32BE(20), height);
  return { target: { tabId, documentId, screenshotId }, width, height, png };
}

function coordinates(shot, viewport, x, y) {
  const point = {
    x: Math.round((viewport.left + x) * shot.width / viewport.width),
    y: Math.round((viewport.top + y) * shot.height / viewport.height),
  };
  assert.ok(point.x >= 0 && point.x < shot.width && point.y >= 0 && point.y < shot.height);
  return point;
}

async function outcome(chat, name, args, expected) {
  const { result } = await chat.tool(name, args);
  assert.equal(result.kind, 'input', JSON.stringify(result));
  assert.equal(result.outcome, expected, JSON.stringify(result));
}

function pointerSequence(events) {
  const down = events.findIndex(event => event.type === 'pointerdown');
  const up = events.findIndex(event => event.type === 'pointerup');
  assert.ok(down >= 0 && up > down);
  for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup']) {
    assert.ok(events.some(event => event.type === type && event.trusted), `Missing trusted ${type}.`);
  }
  assert.equal(events[down].buttons, 1);
  assert.equal(events[up].buttons, 0);
  return events.slice(down + 1, up);
}

async function exercise(app, page, project, fixture, url) {
  const browser = await setupChat(app, page, project, url);
  const initial = await nativeCanvas(app, url);
  assert.deepEqual(initial.clickPixel, initialPixel);
  assert.deepEqual(initial.dragPixel, initialPixel);
  const chat = await startTurn(page, fixture);
  // Coordinate input requires a focused window even when Windows starts Electron in the background.
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].focus());
  await page.waitForFunction(()=>document.hasFocus());
  const first = await screenshot(chat);
  await outcome(chat, 'browser_click_at', { ...first.target, ...coordinates(first, initial, 24, 22) }, 'applied');
  const clicked = await nativeCanvas(app, url);
  pointerSequence(clicked.events.slice(initial.events.length));
  assert.deepEqual(clicked.clickPixel, paintedPixel);
  assert.deepEqual(clicked.dragPixel, initialPixel);

  const clickArgs = shot => ({ ...shot.target, ...coordinates(shot, initial, 24, 22) });
  const drawArgs = shot => ({
    ...shot.target,
    points: [[40, 82], [64, 69], [90, 57], [131, 66]].map(([x, y]) => coordinates(shot, initial, x, y)),
  });
  await outcome(chat, 'browser_drag', drawArgs(first), 'stale_ref');
  assert.deepEqual((await nativeCanvas(app, url)).dragPixel, initialPixel);

  const second = await screenshot(chat);
  assert.notEqual(second.target.screenshotId, first.target.screenshotId);
  await outcome(chat, 'browser_drag', drawArgs(second), 'applied');
  const drawn = await nativeCanvas(app, url);
  const moves = pointerSequence(drawn.events.slice(clicked.events.length));
  assert.ok(moves.some(event => event.type === 'pointermove' && event.trusted && event.buttons === 1));
  assert.ok(moves.some(event => event.type === 'mousemove' && event.trusted && event.buttons === 1));
  assert.deepEqual(drawn.dragPixel, paintedPixel);
  assert.equal(drawn.drawing, false);
  const painted = await screenshot(chat);
  assert.notDeepEqual(painted.png, first.png);

  await manualKey(app, url);
  await outcome(chat, 'browser_click_at', clickArgs(painted), 'stale_ref');
  const afterResume = await nativeCanvas(app, url);
  assert.equal(afterResume.events.filter(event => event.type === 'pointerdown').length,
    drawn.events.filter(event => event.type === 'pointerdown').length);
  await outcome(chat, 'browser_click_at', clickArgs(await screenshot(chat)), 'applied');
  assert.equal(await browser.getByRole('group', { name: 'Подтверждение действия Pi', exact: true }).count(), 0);
  await chat.finish();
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
  assert.ok(option === undefined || (option === '--distribution' && packagePath && unexpected.length === 0),
    'Usage: node tests/desktop/browser-pointer.cjs [--distribution <package-outside-source-tree>]');
  const distribution = packagePath && await realpath(resolve(packagePath));
  if (distribution) {
    const fromSource = relative(await realpath(repo), distribution);
    assert.ok(isAbsolute(fromSource) || fromSource.startsWith('..' + sep), 'Use a package outside the source tree.');
  }
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, prefix));
  const project = join(root, 'Canvas project');
  let fixture;
  let canvas;
  let app;
  try {
    await mkdir(project);
    fixture = await createPiFixture(root, { images: true, compaction: { enabled: false } });
    canvas = await localCanvas();
    const executablePath = distribution ? join(distribution, 'pi-pa.exe') : require('electron');
    const env = { ...fixture.environment, PIPA_PROFILE_DIR: join(root, 'profile') };
    if (distribution) {
      for (const key of Object.keys(env)) if (['PATH', 'PATHEXT'].includes(key.toUpperCase())) delete env[key];
      const windows = Object.entries(env).find(([key]) => key.toUpperCase() === 'SYSTEMROOT')?.[1];
      assert.ok(windows, 'Windows system directory is unavailable.');
      env.PATH = join(windows, 'System32');
    }
    app = await electron.launch({ executablePath, args: distribution ? [] : [repo], cwd: distribution ?? repo, env, timeout: 20_000 });
    const page = await app.firstWindow();
    page.setDefaultTimeout(12_000);
    await exercise(app, page, project, fixture, canvas.url);
    console.log('Electron verified Pi PNG metadata, trusted click and drag on a real canvas, and fresh screenshots after manual input.');
  } finally {
    try { await closeApp(app); }
    finally {
      await Promise.allSettled([fixture?.close(), canvas?.close()]);
      const owned = await realpath(root);
      assert.equal(dirname(owned), base);
      assert.ok(basename(owned).startsWith(prefix));
      await rm(owned, { force: true, recursive: true, maxRetries: 3 });
    }
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
