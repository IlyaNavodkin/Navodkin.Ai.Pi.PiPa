const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdir, mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const { _electron: electron } = require('playwright-core');
const { createPiFixture, messages } = require('../../spikes/pi/r04.cjs');

const repo = resolve(__dirname, '../..');

function chatRow(page, text) {
  const prompt = page.getByText(text, { exact: true }).and(page.locator('.message-user .message-body'));
  return page.getByRole('list', { name: 'История чата' }).locator('.turn').filter({ has: prompt });
}

function phase(page, row, state) {
  return row.and(page.locator(`[data-status="${state}"]`));
}

async function submit(page, text, label, mode) {
  assert.equal(await page.getByRole('button',{name:'Режим отправки'}).count(),0);
  // Supplementary input remains a Core API for existing clients. The composer always queues.
  if(mode==='steer'||mode==='follow_up'){
    await page.evaluate(async ({text,mode})=>{
      const state=await window.piPa.request({type:'snapshot'})
      const active=state.turns.find(t=>!t.inputMode&&t.status==='running')
      await window.piPa.request({type:'turn.send',message:text,requestId:crypto.randomUUID(),
        conversationId:active.conversationId,inputMode:mode,targetTurnId:active.id})
    },{text,mode})
    return
  }
  await page.getByRole('textbox', { name: 'Сообщение для Pi' }).fill(text);
  await page.getByRole('button', { name: label, exact: true }).click();
}

async function verifySupplementary(page, text, mode, targetId) {
  const entry = chatRow(page, text);
  await phase(page, entry, 'succeeded').waitFor();
  assert.equal(await entry.getAttribute('data-input-mode'), mode);
  assert.equal(await entry.getAttribute('data-target-turn-id'), targetId);
  await entry.getByText('Передано Pi', { exact: true }).waitFor();
  assert.equal(await entry.locator('.message-agent').count(), 0);
}

async function verifyCompleted(page, targetId) {
  const active = chatRow(page, messages.initial);
  await phase(page, active, 'succeeded').waitFor();
  const response = (await page.locator('.turn[data-turn-id="'+targetId+'"] .message-agent .message-body').allTextContents()).join('');
  assert.ok(response.includes(messages.firstReply) && response.includes(messages.steerReply) && response.includes(messages.followUpReply));
  await verifySupplementary(page, messages.steer, 'steer', targetId);
  await verifySupplementary(page, messages.followUp, 'follow_up', targetId);
  const next = chatRow(page, messages.queued);
  await phase(page, next, 'succeeded').waitFor();
  const queuedId = await next.getAttribute('data-turn-id');
  assert.equal(await page.locator('.turn[data-turn-id="'+queuedId+'"] .message-agent .message-body').textContent(), messages.queueReply);
}

async function exercise(page, fixture) {
  await submit(page, messages.initial, 'Отправить');
  const first = await fixture.waitFor(1);
  assert.deepEqual(first.users, [messages.initial]);
  const active = chatRow(page, messages.initial);
  await phase(page, active, 'running').waitFor();
  const targetId = await page.evaluate(async (message) => {
    const snapshot = await window.piPa.request({ type: 'snapshot' });
    return snapshot.turns.find((item) => item.message === message)?.id;
  }, messages.initial);
  assert.ok(targetId, 'The active turn must have a persisted ID.');

  await submit(page, messages.steer, 'Уточнить сейчас', 'steer');
  const steer = chatRow(page, messages.steer);
  await phase(page, steer, 'queued').waitFor();
  assert.equal(await steer.getAttribute('data-target-turn-id'), targetId);
  assert.equal(fixture.count, 1);
  first.reply(messages.firstReply);

  const second = await fixture.waitFor(2);
  assert.deepEqual(second.users, [messages.initial, messages.steer]);
  await verifySupplementary(page, messages.steer, 'steer', targetId);
  await submit(page, messages.followUp, 'После текущей работы', 'follow_up');
  const followUp = chatRow(page, messages.followUp);
  await phase(page, followUp, 'queued').waitFor();
  assert.equal(await followUp.getAttribute('data-target-turn-id'), targetId);
  await submit(page, messages.queued, 'В очередь', 'queue');
  const next = page.locator('.pp-queue li').filter({hasText:messages.queued});
  await next.waitFor();
  assert.equal(fixture.count, 2);
  second.reply(messages.steerReply);

  const third = await fixture.waitFor(3);
  assert.deepEqual(third.users, [messages.initial, messages.steer, messages.followUp]);
  await verifySupplementary(page, messages.followUp, 'follow_up', targetId);
  await phase(page, next, 'queued').waitFor();
  third.reply(messages.followUpReply);
  const fourth = await fixture.waitFor(4);
  assert.deepEqual(fourth.users, [messages.initial, messages.steer, messages.followUp, messages.queued]);
  const queue=page.locator('.pp-queue');
  await submit(page,'Первый','В очередь');
  await queue.getByText('Пауза').click();
  await submit(page,'Второй','В очередь');
  await submit(page,'Третий','В очередь');
  const secondRow=queue.locator('li').filter({hasText:'Второй'});
  await secondRow.hover();
  await secondRow.getByRole('button',{name:'Изменить'}).click();
  const editor=queue.getByRole('textbox');
  await editor.fill('Исправлено');
  await editor.press('Enter');
  const fixed=queue.locator('li').filter({hasText:'Исправлено'});
  await fixed.locator('.pp-queue-grip').press('Alt+ArrowUp');
  await queue.locator('li').first().getByText('Исправлено').waitFor();
  await queue.locator('li').last().getByRole('button',{name:'Убрать из очереди'}).click();
  await queue.getByText('Третий').waitFor({state:'hidden'});
  fourth.reply(messages.queueReply);

  await verifyCompleted(page, targetId);
  assert.equal(fixture.count, 4);
  return targetId;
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
  const root = await mkdtemp(join(base, 'pi-pa-desktop-r04-'));
  const profile = join(root, 'profile');
  const project = join(root, 'project');
  let fixture;
  let app;
  async function launch() {
    app = await electron.launch({
      executablePath: require('electron'), args: [repo], cwd: repo,
      env: { ...fixture.environment, PIPA_PROFILE_DIR: profile }, timeout: 20_000,
    });
    const page = await require('./workflow-window.cjs')(app);
    page.setDefaultTimeout(12_000);
    return page;
  }

  try {
    fixture = await createPiFixture(root);
    await mkdir(project);
    const page = await launch();
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, project);
    await page.getByRole('button', { name: 'Открыть папку' }).click();
    await page.getByRole('button', { name: 'Новый чат' }).click();
    await page.getByRole('heading', { name: 'Чат 1', exact: true }).waitFor();
    const targetId = await exercise(page, fixture);

    await closeApp(app);
    app = undefined;
    const reopened = await launch();
    await reopened.getByRole('button', { name: messages.initial, exact: true }).click();
    await verifyCompleted(reopened, targetId);
    assert.equal(fixture.count, 4, 'Restart must not submit another model request.');
    const queue=reopened.locator('.pp-queue');
    await queue.getByText('Продолжить').waitFor();
    assert.equal(await reopened.locator('.pp-session-title bdi').textContent(),basename(project));
    assert.equal(await reopened.locator('.workbench-status,.product-name,.pp-pocket,.pipa-restore-text').count(),0);
    for(const selector of ['.pp-queue','.pipa-composer-box'])
      assert.equal(await reopened.locator(selector).evaluate(node=>getComputedStyle(node).borderTopWidth),'0px');
    assert.deepEqual(await queue.locator('.pp-queue-text').allTextContents(),['Исправлено','Первый']);
    await queue.locator('li').last().getByRole('button',{name:'Отправить'}).click();
    const fifth=await fixture.waitFor(5);
    assert.equal(fifth.users.at(-1),'Первый');
    fifth.reply('Ответ 5');
    await phase(reopened,chatRow(reopened,'Первый'),'succeeded').waitFor();
    assert.equal(fixture.count,5);
    await queue.getByText('Продолжить').click();
    const sixth=await fixture.waitFor(6);
    assert.equal(sixth.users.at(-1),'Исправлено');
    await submit(reopened,'Очистить меня','В очередь');
    await queue.getByText('Очистить всё').click();
    await queue.waitFor({state:'hidden'});
    sixth.reply('Ответ 6');
    await phase(reopened,chatRow(reopened,'Исправлено'),'succeeded').waitFor();
    assert.equal(fixture.count,6);
    console.log('Electron and real Pi delivered steer and follow-up to the active turn, ran the ordinary queue next, and restored history.');
  } finally {
    try { await closeApp(app); }
    finally {
      await fixture?.close();
      if (dirname(root) === base && basename(root).startsWith('pi-pa-desktop-r04-')) {
        await rm(root, { force: true, recursive: true, maxRetries: 3 });
      }
    }
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
