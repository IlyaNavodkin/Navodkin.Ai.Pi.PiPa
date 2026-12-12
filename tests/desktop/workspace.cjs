const assert = require('node:assert/strict');
const dock = (page, name) => page.locator(`.dock-slot[data-panel=${name}]`);

async function exerciseWorkspace(page) {
  const left = page.getByRole('separator', { name: /Ширина панели.*слева$/ });
  const right = page.getByRole('separator', { name: /Ширина панели.*справа$/ });
  const startLeft = Number(await left.getAttribute('aria-valuenow'));
  const startRight = Number(await right.getAttribute('aria-valuenow'));
  await left.press('ArrowRight');
  assert.equal(Number(await left.getAttribute('aria-valuenow')), startLeft + 16);
  const bounds = await right.boundingBox();
  assert.ok(bounds);
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + 35);
  await page.mouse.down();
  await page.mouse.move(bounds.x - 26, bounds.y + 35, { steps: 4 });
  await page.mouse.up();
  assert.ok(Number(await right.getAttribute('aria-valuenow')) > startRight);

  await page.getByRole('button', { name: 'Свернуть панель «Контекст»' }).press('Enter');
  assert.equal(await dock(page, 'context').getAttribute('data-open'), 'false');
  await page.getByRole('group', { name: 'Боковые панели' }).getByRole('button', { name: 'Контекст' }).press('Enter');
  assert.equal(await dock(page, 'context').getAttribute('data-open'), 'true');
  for (const name of ['Навигация', 'Контекст']) {
    await page.getByRole('button', { name: 'Развернуть панель · ' + name }).press('Enter');
    await page.locator('.dock-icon[aria-pressed=true]').waitFor();
    await page.keyboard.press('Escape');
    await left.waitFor();
    await right.waitFor();
  }
  assert.equal(Number(await left.getAttribute('aria-valuenow')), startLeft + 16);
  assert.ok(Number(await right.getAttribute('aria-valuenow')) > startRight);
}

async function verifySavedWorkspace(page, savedLayout) {
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('pipa.ui.layout.v1'))), savedLayout);
  assert.equal(await dock(page, 'navigation').getAttribute('data-open'), 'false');
  assert.equal(await dock(page, 'context').getAttribute('data-open'), 'false');
  const controls = page.getByRole('group', { name: 'Боковые панели' });
  await controls.getByRole('button', { name: 'Навигация' }).press('Enter');
  await controls.getByRole('button', { name: 'Контекст' }).press('Enter');
  assert.equal(await dock(page, 'navigation').getAttribute('data-open'), 'true');
  assert.equal(await dock(page, 'context').getAttribute('data-open'), 'true');
  assert.ok(Number(await dock(page, 'navigation').evaluate(element => element.getBoundingClientRect().width)) > 240);
}

module.exports = { exerciseWorkspace, verifySavedWorkspace };
