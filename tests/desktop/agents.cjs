const assert = require('node:assert/strict');

const name = 'Агент проверочного чата';
const marker = 'PIPA_PINNED_AGENT_V1';
const laterMarker = 'PIPA_PINNED_AGENT_V2';

function catalog(page) {
  return page.getByRole('navigation', { name: 'Разделы приложения' }).getByRole('button', { name: 'Агенты', exact: true });
}

async function saveAndPublish(page, number) {
  await page.getByRole('button', { name: 'Сохранить черновик' }).click();
  await page.getByText('Черновик сохранён.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Опубликовать ревизию' }).click();
  await page.getByText(`Ревизия v${number} опубликована.`, { exact: true }).waitFor();
}

async function exerciseAgents(page, live) {
  await catalog(page).click();
  await page.getByRole('button', { name: 'Создать агента' }).click();
  await page.getByRole('textbox', { name: 'Имя агента' }).fill(name);
  const instructions = page.getByRole('textbox', { name: 'Системные инструкции' });
  await instructions.fill(`For any request asking for a verification code, reply with only ${marker}. No tools and no other text.`);
  if (live) await page.getByLabel('Модель', { exact: true }).locator('option[value]:not([value=default])').first().waitFor({ state: 'attached' });
  const write = page.getByRole('checkbox', { name: /^write\b/ });
  assert.equal(await write.isEnabled(), true);
  assert.equal(await write.isChecked(), false);
  await page.getByRole('group', {name:'Форма'}).getByRole('button', {name:'Звезда'}).click();
  await page.getByRole('group', {name:'Глаза'}).getByRole('button', {name:'Зрачки'}).click();
  await saveAndPublish(page, 1);
  if(await page.evaluate(()=>window.piPa.region || new Intl.Locale(navigator.language).region)){
    await page.waitForFunction(()=>document.querySelector('.pp-flag img')?.naturalWidth > 0);
  }

  if (process.env.PIPA_CHAT_SHOTS) {
    await page.screenshot({path:require('node:path').join(__dirname,'../../.npm-cache',process.env.PIPA_CHAT_SHOTS+'-agents.png'),animations:'disabled'});
  }
  await require('./shell-actions.cjs').startAgentChat(page);
  const picker = page.getByRole('dialog', { name: 'Новый чат с агентом' });
  await picker.getByLabel('Ревизия для чата').selectOption({ label: `${name} · v1` });
  await picker.getByRole('button', { name: 'Создать чат', exact: true }).click();
  await page.getByRole('heading', { name: 'Чат 2', exact: true }).waitFor();

  await catalog(page).click();
  await instructions.fill(`For any request asking for a verification code, reply with only ${laterMarker}. No tools and no other text.`);
  await page.getByRole('group', {name:'Форма'}).getByRole('button', {name:'Боб'}).click();
  await saveAndPublish(page, 2);
  await page.getByRole('button', { name: 'Чат 2', exact: true }).click();
  await page.locator('[aria-label="Ревизия агента чата"]').getByText(`${name} · v1`, { exact: true }).waitFor();

  if (live) {
    await page.getByRole('textbox', { name: 'Сообщение для Pi' }).fill('What verification code is specified in your instructions? Reply with only that code.');
    await page.getByRole('button', { name: 'Отправить' }).click();
    const outcome = page.getByRole('list', { name: 'История чата' }).locator('[data-status=succeeded], [data-status=failed], [data-status=interrupted]');
    await outcome.waitFor({ timeout: 90_000 });
    assert.equal(await outcome.getAttribute('data-status'), 'succeeded');
    assert.equal((await outcome.locator('.message-agent .message-body').textContent()).trim(), marker);
  }
  console.log('Verified the working agent catalog and immutable chat revision.');
}

async function verifySavedAgents(page, live) {
  await page.getByRole('button', { name: live ? /^What verification code/ : 'Чат 2', exact: true }).click();
  await page.locator('[aria-label="Ревизия агента чата"]').getByText(`${name} · v1`, { exact: true }).waitFor();
  if (live) assert.equal((await page.locator('[data-status=succeeded] .message-agent .message-body').textContent()).trim(), marker);
  await catalog(page).click();
  await page.locator('.agent-context-note').filter({hasText:'Опубликована v2'}).waitFor();
  const { agents } = await page.evaluate(() => window.piPa.request({ type: 'agent.list' }));
  assert.equal(agents.length, 1);
  assert.deepEqual(agents[0].revisions.map(r => r.settings.appearance.shape), ['star', 'bean']);
  assert.ok(agents[0].revisions.every(r => r.settings.appearance.eyes === 'pupil'));
  assert.deepEqual(agents[0].revisions.map(revision => revision.number), [1, 2]);
}

module.exports = { exerciseAgents, verifySavedAgents };
