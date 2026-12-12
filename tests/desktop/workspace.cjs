const assert = require('node:assert/strict');
const { mkdir } = require('node:fs/promises');
const { isAbsolute, join } = require('node:path');

const agentName = 'Агент интерфейса';
const schemeName = 'Проверка макета';
const dock = (page, name) => page.locator(`.dock-slot[data-panel=${name}]`);
const grip = (page, title) => page.getByRole('button', { name: `Переместить панель «${title}»` });
const side = (page, left) => page.locator(`.workspace[data-left-dock=${left}]`).waitFor();
const nav = (page, name) => page.getByRole('navigation', { name: 'Разделы приложения' }).getByRole('button', { name, exact: true });

async function dragPanel(page, name, target) {
  const handle = await grip(page, name).boundingBox();
  const destination = await dock(page, target).locator('.dock-head').boundingBox();
  assert.ok(handle && destination);
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(destination.x + destination.width / 2, destination.y + destination.height / 2, { steps: 12 });
  await page.mouse.up();
}

async function screenshot(page, file) {
  const directory = process.env.PIPA_SCREENSHOT_DIR;
  if (!directory) return;
  assert.ok(isAbsolute(directory), 'PIPA_SCREENSHOT_DIR must be absolute');
  await mkdir(directory, { recursive: true });
  await page.screenshot({ path: join(directory, file), animations: 'disabled' });
}

async function exerciseWorkspace(page, dark) {
  await page.getByRole('heading', { name: 'Подготовка документации' }).waitFor();
  await dark();
  await screenshot(page, '01-workspace.png');
  await page.getByRole('button', { name: 'README.md', exact: true }).click();
  await page.locator('.fixture-code figcaption').getByText('README.md', { exact: true }).waitFor();

  await dragPanel(page, 'Навигация', 'context');
  await side(page, 'context');
  await page.locator('.fixture-code figcaption').getByText('README.md', { exact: true }).waitFor();
  await dragPanel(page, 'Контекст', 'navigation');
  await side(page, 'navigation');
  await grip(page, 'Навигация').press('Enter');
  await side(page, 'context');
  await grip(page, 'Контекст').press('Enter');
  await side(page, 'navigation');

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

  await nav(page, 'Агенты').click();
  await page.getByRole('button', { name: 'Демо-каталог' }).click();
  await page.getByRole('button', { name: 'Создать агента' }).click();
  await page.getByRole('textbox', { name: 'Имя агента' }).fill(agentName);
  await page.getByRole('textbox', { name: 'Описание', exact: true }).fill('Сверяет интерфейс и критерии приёмки.');
  await page.getByRole('textbox', { name: 'Системные инструкции' }).fill('Проверь обе темы и клавиатурный фокус.');
  await page.getByRole('button', { name: 'Сохранить черновик' }).click();
  await page.getByRole('button', { name: 'Опубликовать ревизию' }).click();
  await page.getByText('Ревизия v1 опубликована.', { exact: true }).waitFor();
  await grip(page, 'Контекст').press('Enter');
  await side(page, 'context');
  await dock(page, 'context').getByRole('complementary', { name: 'Доступ агента' }).waitFor();
  await grip(page, 'Контекст').press('Enter');
  await side(page, 'navigation');
  await screenshot(page, '02-agents.png');
  await page.getByRole('textbox', { name: 'Системные инструкции' }).fill('Проверь обе темы, фокус и перенос панелей.');
  await page.getByRole('button', { name: 'Опубликовать ревизию' }).click();
  await page.getByText('Ревизия v2 опубликована.', { exact: true }).waitFor();
  const agent = await page.evaluate(name => JSON.parse(localStorage.getItem('pipa.ui.agents.v1')).find(item => item.name === name), agentName);
  assert.notEqual(agent.revisions[0].id, agent.revisions[1].id);
  assert.notEqual(agent.revisions[0].settings.instructions, agent.revisions[1].settings.instructions);

  await nav(page, 'Схемы').click();
  await page.getByRole('button', { name: 'Демо-схемы', exact: true }).click();
  const canvas = page.locator('.react-flow');
  await canvas.locator('.react-flow__edge').first().waitFor({ state: 'attached' });
  const review = canvas.locator('.react-flow__node').filter({ hasText: 'Ревью изменений' });
  await review.click();
  await page.getByLabel('Ревизия агента').waitFor();
  await screenshot(page, '03-workflows.png');
  if (process.env.PIPA_SCREENSHOT_DIR) {
    await page.getByRole('group', { name: 'Тема оформления' }).getByRole('button', { name: 'Светлая' }).click();
    await page.locator('html[data-mantine-color-scheme=light]').waitFor();
    await screenshot(page, '04-workflows-light.png');
    await dark();
  }
  const nodeBounds = await review.boundingBox();
  assert.ok(nodeBounds);
  const initialPosition = await review.getAttribute('style');
  await page.mouse.move(nodeBounds.x + nodeBounds.width / 2, nodeBounds.y + nodeBounds.height / 2);
  await page.mouse.down();
  await page.mouse.move(nodeBounds.x + nodeBounds.width / 2 + 36, nodeBounds.y + nodeBounds.height / 2 + 28, { steps: 6 });
  await page.mouse.up();
  assert.notEqual(await review.getAttribute('style'), initialPosition);
  const viewport = canvas.locator('.react-flow__viewport');
  const beforeZoom = await viewport.getAttribute('style');
  await canvas.locator('.react-flow__controls-zoomin').click();
  await page.waitForFunction(before => document.querySelector('.react-flow__viewport')?.getAttribute('style') !== before, beforeZoom);
  await review.click();
  await page.getByLabel('Ревизия агента').selectOption({ label: `${agentName} · v1` });
  await page.getByRole('button', { name: 'Сохранить черновик' }).click();
  await page.getByRole('button', { name: /Новая схема/ }).click();
  await page.getByLabel('Название схемы').fill(schemeName);
  await page.getByRole('button', { name: 'Добавить узел Условие' }).click();
  await page.getByRole('button', { name: 'Проверить', exact: true }).click();
  await page.locator('.wf-notice[role=alert]').waitFor();
  await page.getByRole('button', { name: 'Удалить узел' }).click();
  await page.getByRole('button', { name: 'Опубликовать', exact: true }).click();
  await page.getByText('Опубликована ревизия v1.', { exact: true }).waitFor();
  const snapshot = await page.evaluate(() => window.piPa.request({ type: 'snapshot' }));
  assert.deepEqual(snapshot.projects, [], 'mock changes must not create Core projects');
  assert.deepEqual(snapshot.turns, [], 'mock changes must not create Core turns');
  console.log('Verified panel dragging and resizing, local agent revisions and workflow editing.');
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
  await nav(page, 'Агенты').click();
  await page.getByRole('button', { name: 'Демо-каталог' }).click();
  await page.getByRole('button', { name: new RegExp(agentName) }).click();
  assert.equal(await page.getByRole('textbox', { name: 'Системные инструкции' }).inputValue(), 'Проверь обе темы, фокус и перенос панелей.');
  await nav(page, 'Схемы').click();
  await page.getByRole('button', { name: 'Демо-схемы', exact: true }).click();
  await page.getByRole('button', { name: new RegExp(schemeName) }).click();
  await page.getByRole('heading', { name: schemeName, exact: true }).waitFor();
  assert.ok(Number(await dock(page, 'navigation').evaluate(element => element.getBoundingClientRect().width)) > 240);
}

module.exports = { exerciseWorkspace, verifySavedWorkspace };
