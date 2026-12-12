const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow, WebContentsView } = require('electron');
const { chromium } = require('playwright-core');

const [profile, mode] = process.argv.slice(2);
if (!profile) throw new Error('Use node spikes/browser/run.cjs to launch this spike.');
const manual = mode === '--manual';
const shellTitle = 'pi-pa Browser Spike Shell';
const timeout = 8_000;
const webPreferences = { sandbox: true, contextIsolation: true, nodeIntegration: false };

app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.commandLine.appendSwitch('remote-debugging-port', '0');
app.on('window-all-closed', () => {});

async function serveFixtures() {
  const files = new Map();
  for (const name of ['shell.html', 'shared.html', 'shared.js']) {
    files.set(`/${name}`, await readFile(join(__dirname, 'fixtures', name)));
  }
  const server = createServer((request, response) => {
    const body = files.get(request.url);
    if (request.method !== 'GET' || !body) {
      response.writeHead(request.url === '/favicon.ico' ? 204 : 404).end();
      return;
    }
    response.writeHead(200, {
      'Content-Type': request.url.endsWith('.html') ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; frame-ancestors 'none'",
    }).end(body);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server;
}

async function getCdpEndpoint() {
  const deadline = Date.now() + timeout;
  do {
    try {
      const activePort = await readFile(join(profile, 'DevToolsActivePort'), 'utf8');
      const [port, websocketPath] = activePort.trim().split(/\r?\n/);
      assert.match(port, /^[1-9]\d{0,4}$/);
      assert.match(websocketPath, /^\/devtools\/browser\/[\w-]+$/);
      return `ws://127.0.0.1:${port}${websocketPath}`;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await delay(50);
  } while (Date.now() < deadline);
  throw new Error('Electron did not publish DevToolsActivePort in the isolated profile.');
}

async function checkSharedView(window, view, page) {
  const input = page.getByRole('textbox', { name: 'Human input' });
  const document = page.getByRole('main');
  assert.match(await document.ariaSnapshot({ timeout }), /textbox "Human input"/);
  await input.waitFor({ timeout });
  console.log('PASS: Playwright resolved the fixture in the Electron WebContentsView.');

  const contents = view.webContents;
  window.focus();
  contents.focus();
  if (manual) {
    console.log('Type a value in the Human input field and press Enter to continue.');
  } else {
    await page.waitForFunction(() => document.hasFocus() && document.activeElement?.id === 'human-input', undefined, { timeout });
    for (const char of 'human') contents.sendInputEvent({ type: 'char', keyCode: char });
    contents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
    contents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
  }

  const typed = await page.waitForFunction(() => {
    const value = document.querySelector('#human-input')?.value;
    return value?.trim() && document.title === `Human: ${value}` ? value : null;
  }, undefined, { timeout: manual ? 120_000 : timeout });
  const value = await typed.jsonValue();
  if (!manual) assert.equal(value, 'human');
  console.log('PASS: Playwright observed trusted input delivered through Electron.');

  await page.getByRole('button', { name: 'Submit as agent' }).click({ timeout });
  const expected = `Agent submitted: ${value}`;
  await page.waitForFunction((title) => document.title === title, expected, { timeout });
  assert.equal(contents.getTitle(), expected);
  assert.equal(window.webContents.getTitle(), shellTitle);
  console.log('PASS: The Playwright click changed the Electron view instead of the shell.');

  const scale = await page.evaluate(() => window.devicePixelRatio);
  contents.setZoomFactor(1.25);
  await page.waitForFunction((initialScale) => window.devicePixelRatio > initialScale, scale, { timeout });
  const png = await page.screenshot({ timeout });
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  console.log('PASS: Playwright observed Electron zoom and captured a PNG.');
  return expected;
}

function selectFixturePage(browser, fixtureUrl) {
  const pages = browser.contexts().flatMap((context) => context.pages());
  const candidates = pages.filter((page) => page.url() === fixtureUrl);
  assert.equal(candidates.length, 1, `Expected one fixture target. Playwright saw: ${pages.map((page) => page.url()).join(', ')}`);
  return candidates[0];
}

async function run() {
  console.log(`Electron ${process.versions.electron}; Chromium ${process.versions.chrome}; Node ${process.versions.node}; Playwright Core ${require('playwright-core/package.json').version}`);
  const server = await serveFixtures();
  const origin = `http://127.0.0.1:${server.address().port}`;
  const fixtureUrl = `${origin}/shared.html`;
  const window = new BrowserWindow({ width: 800, height: 480, show: false, webPreferences });
  const view = new WebContentsView({ webPreferences: { ...webPreferences, partition: 'pi-pa-browser-spike' } });
  view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  view.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  window.contentView.addChildView(view);
  const layout = () => {
    const [width, height] = window.getContentSize();
    view.setBounds({ x: 0, y: 80, width, height: Math.max(0, height - 80) });
  };
  layout();
  window.on('resize', layout);
  window.on('closed', () => {
    if (!view.webContents.isDestroyed()) view.webContents.close();
  });

  let browser;
  try {
    await Promise.all([window.loadURL(`${origin}/shell.html`), view.webContents.loadURL(fixtureUrl)]);
    window.show();
    const endpoint = await getCdpEndpoint();
    const cdpOptions = { noDefaults: true, timeout };
    browser = await chromium.connectOverCDP(endpoint, cdpOptions);
    const expected = await checkSharedView(window, view, selectFixturePage(browser, fixtureUrl));
    await browser.close();
    browser = undefined;

    assert.equal(view.webContents.getTitle(), expected);
    browser = await chromium.connectOverCDP(endpoint, cdpOptions);
    assert.equal(await selectFixturePage(browser, fixtureUrl).getByRole('status').textContent({ timeout }), expected);
    console.log('PASS: CDP reconnected to the existing fixture with its DOM state intact.');
  } finally {
    if (browser) await browser.close();
    if (!window.isDestroyed()) window.destroy();
    server.close();
  }
}

app.whenReady().then(run).then(() => app.exit(0), (error) => {
  console.error(error);
  app.exit(1);
});
