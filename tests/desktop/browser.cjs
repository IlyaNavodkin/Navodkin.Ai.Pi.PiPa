const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { setTimeout } = require('node:timers/promises');

const marker = 'PIPA_SHARED_BROWSER_ALPHA';
const alphaTitle = 'pi-pa fixture alpha';
const betaTitle = 'pi-pa fixture beta';

async function eventually(check, reason) {
  const until = Date.now() + 6000;
  while (Date.now() < until) {
    if (await check()) return;
    await setTimeout(40);
  }
  assert.fail(reason);
}

function nativeTab(app, origin) {
  return app.evaluate(({ BrowserWindow }, url) => {
    const window = BrowserWindow.getAllWindows()[0];
    const view = window.contentView.children.find(candidate => candidate.webContents?.getURL().startsWith(url));
    return view ? { id: view.webContents.id, url: view.webContents.getURL(), bounds: view.getBounds() } : null;
  }, origin);
}

async function exerciseBrowser(app, page, live) {
  const server = createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    const alpha = new URL(request.url, 'http://127.0.0.1').pathname === '/alpha';
    response.end(`<!doctype html><meta charset="utf-8"><title>${alpha ? alphaTitle : betaTitle}</title>
      <h1>${alpha ? marker : 'Another local page'}</h1>
      <a href="${alpha ? '/beta' : '/alpha'}">Next page</a>
      <form><label>Private field <input type="password" value="fixture-not-for-observation"></label></form>`);
  });
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;
    const openBrowser = () => page.getByRole('button', { name: 'Браузер', exact: true }).click();
    const group = page.getByRole('region', { name: 'Общий браузер' });
    const address = group.getByRole('textbox', { name: 'Адрес браузера' });
    const activeTab = title => group.getByRole('button', { name: title, exact: true, pressed: true });
    const visit = async url => { await address.fill(url); await address.press('Enter'); };

    if (live) {
      await page.getByRole('navigation', { name: 'Разделы приложения' }).getByRole('button', { name: 'Агенты' }).click();
      await page.getByRole('button', { name: 'Создать агента' }).click();
      await page.getByRole('textbox', { name: 'Имя агента' }).fill('Общая вкладка');
      assert.ok(await page.getByRole('checkbox', { name: 'Просмотр общей вкладки', exact: true }).isChecked());
      await page.getByRole('button', { name: 'Сохранить черновик' }).click();
      await page.getByText('Черновик сохранён.', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Опубликовать ревизию' }).click();
      await page.getByText('Ревизия v1 опубликована.', { exact: true }).waitFor();
      await page.getByRole('button', { name: 'Чат с агентом', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Новый чат с агентом' });
      await dialog.getByLabel('Ревизия для чата').selectOption({ label: 'Общая вкладка · v1' });
      await dialog.getByRole('button', { name: 'Создать чат', exact: true }).click();
      await page.getByRole('heading', { name: 'Чат 2', exact: true }).waitFor();
    }

    await openBrowser();
    await group.getByRole('button', { name: 'Новая вкладка' }).waitFor();
    await visit('file:///not-allowed.html');
    await group.getByRole('alert').getByText(/HTTP/).waitFor();
    await visit(`${origin}/alpha`);
    await activeTab(alphaTitle).waitFor();
    await eventually(async () => Boolean(await nativeTab(app, origin)), 'Expected the fixture in an attached native WebContentsView');
    const alpha = await nativeTab(app, origin);

    await app.evaluate(async ({ webContents }, id) => {
      const contents = webContents.fromId(id);
      const position = await contents.executeJavaScript(`(() => { const r = document.querySelector('a').getBoundingClientRect(); return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)}; })()`);
      contents.focus();
      contents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...position });
      contents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...position });
    }, alpha.id);
    await activeTab(betaTitle).waitFor();
    await group.getByRole('button', { name: 'Назад', exact: true }).click();
    await activeTab(alphaTitle).waitFor();
    assert.equal((await nativeTab(app, origin)).id, alpha.id, 'Back should use the existing WebContents');

    await page.locator('[data-panel="context"]').getByRole('separator').press('ArrowLeft');
    await eventually(async () => (await nativeTab(app, origin))?.bounds.x < alpha.bounds.x, 'The same native tab should follow its dock');
    await page.getByRole('button', { name: 'Свернуть панель «Контекст»' }).press('Enter');
    await eventually(async () => (await nativeTab(app, origin)) === null, 'A collapsed dock must detach the native view');
    await page.getByRole('group', { name: 'Боковые панели' }).getByRole('button', { name: 'Контекст' }).press('Enter');
    await eventually(async () => (await nativeTab(app, origin))?.id === alpha.id, 'Restoring the dock should preserve page state');

    await group.getByRole('button', { name: 'Новая вкладка' }).click();
    await visit(`${origin}/beta`);
    await activeTab(betaTitle).waitFor();
    assert.notEqual((await nativeTab(app, origin)).id, alpha.id);
    await group.getByRole('button', { name: `Закрыть вкладку «${betaTitle}»` }).click();
    await activeTab(alphaTitle).waitFor();
    assert.equal((await nativeTab(app, origin)).id, alpha.id);

    if (live) {
      const current = `${origin}/alpha?new-document=1`;
      await visit(current);
      await eventually(async () => (await nativeTab(app, origin))?.url === current, 'Expected the new document in the attached native tab');
      await group.getByRole('button', { name: 'Обновить страницу', exact: true }).waitFor();

      await page.getByRole('textbox', { name: 'Сообщение для Pi' }).fill('Use browser_tabs to get the exact tabId and documentId, then browser_snapshot. Read the heading from the shared page. Reply with only that heading, using only those browser tools.');
      await page.getByRole('button', { name: 'Отправить' }).click();
      const outcome = page.getByRole('list', { name: 'История чата' }).locator('[data-status=succeeded], [data-status=failed], [data-status=interrupted]');
      await outcome.waitFor({ timeout: 90_000 });
      assert.equal(await outcome.getAttribute('data-status'), 'succeeded');
      assert.equal((await outcome.locator('.message-agent .message-body').textContent()).trim(), marker);
    }
    console.log(`Verified live WebContentsView navigation, tab lifecycle, layout and security${live ? ', with page content read by Pi' : ''}.`);
  } finally {
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
  }
}

module.exports = { exerciseBrowser };
