const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdir, mkdtemp, rm } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { _electron: electron } = require('playwright-core');
const { createPiFixture, fixtureModels } = require('../../spikes/pi/r04.cjs');

const repo = resolve(__dirname, '../..');
const agentName = 'Параллельные чаты';
const fixtureTitle = 'pi-pa local parallel tab';
const heading = 'PIPA_PARALLEL_SHARED_HEADING';
const denied = 'Текущая вкладка браузера недоступна для этого чата.';
const first = {
  title: 'Чат 1', prompt: 'PIPA_PARALLEL_FIRST', partial: 'FIRST_STREAM ', reply: 'FIRST_FINAL',
  model: fixtureModels.model, thinking: undefined, toolStatus: 'Ошибка', usage: { input: 28, output: 10 },
};
const second = {
  title: 'Чат 2', prompt: 'PIPA_PARALLEL_SECOND', partial: 'SECOND_STREAM ', reply: 'SECOND_FINAL',
  model: fixtureModels.reasoningModel, thinking: 'low', toolStatus: 'Готово', usage: { input: 52, output: 16 },
};

function history(page) {
  return page.getByRole('list', { name: 'История чата' });
}

function row(page, chat) {
  const prompt = page.getByText(chat.prompt, { exact: true }).and(page.locator('.message-user .message-body'));
  return history(page).locator('.turn').filter({ has: prompt });
}

function selectedChat(page, chat) {
  return page.getByRole('button', { name: chat.title, exact: true }).and(page.locator('[aria-current=true]'));
}

async function openChat(page, chat) {
  await page.getByRole('button', { name: chat.title, exact: true }).click();
  await selectedChat(page, chat).waitFor();
  await page.getByRole('heading', { name: chat.title, exact: true }).waitFor();
}

function snapshot(page) {
  return page.evaluate(() => window.piPa.request({ type: 'snapshot' }));
}

function conversation(state, chat) {
  const current = state.conversations.find(item => item.title === chat.title);
  assert.ok(current, `Missing ${chat.title}`);
  return current;
}

function verifyTurn(state, chat, id, status) {
  const turns = state.turns.filter(item => item.conversationId === id);
  assert.equal(turns.length, 1, `Expected one turn in ${chat.title}`);
  const [turn] = turns;
  assert.equal(turn.message, chat.prompt);
  assert.equal(turn.status, status);
  if (status === 'succeeded') {
    assert.equal(turn.text, chat.partial + chat.reply);
    assert.deepEqual(turn.activity?.usage, {
      ...chat.usage, cacheRead: 0, cacheWrite: 0, reasoning: 0,
      lastInput: { modelId: fixtureModels.provider + '/' + chat.model, tokens: chat===first ? 17 : 29 },
    });
  }
  return turn.id;
}

async function createChats(page) {
  await page.getByRole('navigation', { name: 'Разделы приложения' }).getByRole('button', { name: 'Агенты' }).click();
  await page.getByRole('button', { name: 'Создать агента' }).click();
  await page.getByRole('textbox', { name: 'Имя агента' }).fill(agentName);
  await page.getByRole('checkbox', { name: 'Просмотр общей вкладки' }).check();
  await page.getByRole('button', { name: 'Сохранить черновик' }).click();
  await page.getByText('Черновик сохранён.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Опубликовать ревизию' }).click();
  await page.getByText('Ревизия v1 опубликована.', { exact: true }).waitFor();

  for (const chat of [first, second]) {
    await require('./shell-actions.cjs').startAgentChat(page);
    const picker = page.getByRole('dialog', { name: 'Новый чат с агентом' });
    await picker.getByLabel('Ревизия для чата').selectOption({ label: `${agentName} · v1` });
    await picker.getByRole('button', { name: 'Создать чат', exact: true }).click();
    await selectedChat(page, chat).waitFor();
  }
}

async function configureSecondChat(page) {
  await page.getByRole('button', { name: 'Модель и рассуждение', exact: true }).click();
  const form = page.getByRole('form', { name: 'Настройки модели чата' });
  await form.locator('[data-model-id='+JSON.stringify(`${fixtureModels.provider}/${second.model}`)+']').click();
  const depth = form.getByRole('slider', { name: 'Глубина рассуждения чата' });
  await depth.press('Home');
  for(let step=0;step<3;step++) await depth.press('ArrowRight');
  assert.equal(await depth.getAttribute('data-level'),second.thinking);
  await form.getByRole('button', { name: 'Сохранить настройки чата', exact: true }).click();
  await form.getByText('Ожидает применения перед следующим запросом Pi.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Модель и рассуждение', exact: true }).click();
}

async function submit(page, text) {
  await page.getByRole('textbox', { name: 'Сообщение для Pi' }).fill(text);
  await page.getByRole('button', { name: 'Отправить', exact: true }).click();
}

async function send(page, fixture, index, chat) {
  await submit(page, chat.prompt);
  const call = await fixture.waitFor(index);
  chat.title = chat.prompt;
  verifyWire(call, chat);
  assert.deepEqual(call.context.filter(item => item.role !== 'system'), [{ role: 'user', text: chat.prompt }]);
  call.delta(chat.partial);
  await streaming(page, chat);
  return call;
}

async function streaming(page, chat) {
  const active = row(page, chat).and(page.locator('[data-status="running"]'));
  await active.locator('.message-agent .message-body').filter({ hasText: chat.partial.trim() }).waitFor();
  assert.equal(await history(page).locator('.turn').count(), 1);
}

function verifyWire(call, chat) {
  assert.deepEqual(call.users, [chat.prompt]);
  assert.equal(call.model, chat.model);
  assert.equal(call.reasoningEffort, chat.thinking);
}

function toolContext(call, chat) {
  verifyWire(call, chat);
  const context = call.context.filter(item => item.role !== 'system');
  assert.deepEqual(context.map(item=>item.role),chat===second?['user','assistant','tool','assistant','tool']:['user','assistant','tool']);
  assert.equal(context[1].text,chat.partial);
  return context.at(-1).text;
}

async function verifyCompleted(page, chat) {
  const completed = row(page, chat).and(page.locator('[data-status="succeeded"]'));
  await completed.waitFor();
  // A tool separates two response segments in the chronological feed.
  assert.deepEqual(await completed.locator('.message-agent .message-body').allTextContents(), [chat.partial, chat.reply]);
  const progress = completed.locator('details.pp-progress');
  await progress.locator('summary').click();
  await progress.getByText('Токены за ход', {exact:true}).waitFor();
  assert.deepEqual(await progress.locator('dd').allTextContents(), [String(chat.usage.input),String(chat.usage.output),'0','0']);
  const card=completed.locator('[data-feed=tool-result]').filter({has:page.locator('summary code',{hasText:'browser_snapshot'})});
  assert.equal(await card.locator('summary small').textContent(),chat.toolStatus);
  assert.equal(await history(page).locator('.turn').count(), 1);
}

async function resume(page, fixture, index, chat, savedContext) {
  const prompt = `${chat.prompt}_RESUME`;
  const reply = `${chat.reply}_RESUMED`;
  await openChat(page, chat);
  await submit(page, prompt);
  const call = await fixture.waitFor(index);
  assert.equal(call.model, chat.model);
  assert.equal(call.reasoningEffort, chat.thinking);
  assert.deepEqual(call.context.filter(item => item.role !== 'system'), [
    ...savedContext,
    { role: 'assistant', text: chat.reply },
    { role: 'user', text: prompt },
  ]);
  call.reply(reply);
  const completed = row(page, { prompt }).and(page.locator('[data-status="succeeded"]'));
  await completed.waitFor();
  assert.equal(await completed.locator('.message-agent .message-body').textContent(), reply);
}

async function waitForNativeTab(app, url, previousId) {
  const until = Date.now() + 8_000;
  do {
    const id = await app.evaluate(({ BrowserWindow }, expectedUrl) => {
      const tab = BrowserWindow.getAllWindows()[0].contentView.children
        .find(view => view.webContents?.getURL() === expectedUrl && view.getBounds().width > 0);
      return tab?.webContents.id;
    }, url);
    if (id !== undefined) {
      if (previousId !== undefined) assert.equal(id, previousId, 'Returning to the owner should restore its native tab.');
      return id;
    }
    await delay(50);
  } while (Date.now() < until);
  assert.fail('The local fixture tab never attached to the Electron window.');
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
  const root = await mkdtemp(join(base, 'pi-pa-desktop-parallel-'));
  const profile = join(root, 'profile');
  const project = join(root, 'project');
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end(`<!doctype html><meta charset="utf-8"><title>${fixtureTitle}</title><h1>${heading}</h1>`);
  });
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
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    const url = `http://127.0.0.1:${server.address().port}/parallel`;
    await mkdir(project);
    const page = await launch();
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, project);
    await page.getByRole('button', { name: 'Открыть папку' }).click();
    await page.getByRole('button', {name:'Новый чат', exact:true}).waitFor();
    await createChats(page);
    await configureSecondChat(page);

    const initial = await snapshot(page);
    const firstScope = conversation(initial, first);
    const secondScope = conversation(initial, second);
    assert.notEqual(firstScope.id, secondScope.id);
    assert.equal(firstScope.projectId, secondScope.projectId);
    assert.ok(firstScope.agentRevisionId);
    assert.equal(firstScope.agentRevisionId, secondScope.agentRevisionId);

    await openChat(page, first);
    await page.getByRole('button', { name: 'Браузер', exact: true }).click();
    const browser = page.getByRole('region', { name: 'Общий браузер' });
    const address = browser.getByRole('textbox', { name: 'Адрес браузера' });
    await address.fill(url);
    await address.press('Enter');
    await browser.getByRole('button', { name: fixtureTitle, exact: true, pressed: true }).waitFor();
    const nativeId = await waitForNativeTab(app, url);
    const firstRound = await send(page, fixture, 1, first);

    await openChat(page, second);
    await address.fill(url);
    await address.press('Enter');
    const secondNativeId=await waitForNativeTab(app,url);
    assert.notEqual(secondNativeId,nativeId,'Other chat owns a different native tab.');
    const secondRound = await send(page, fixture, 2, second);
    const active = await snapshot(page);
    const firstTurn = verifyTurn(active, first, firstScope.id, 'running');
    const secondTurn = verifyTurn(active, second, secondScope.id, 'running');
    assert.notEqual(firstTurn, secondTurn);

    secondRound.toolCall('call_parallel_second_tabs','browser_tabs',{},{input:0,output:0});
    const secondTabs=await fixture.waitFor(3);
    const owned=JSON.parse(secondTabs.context.findLast(item=>item.role==='tool').text);
    assert.equal(owned.kind,'tabs');
    const secondTarget={tabId:owned.tabId,documentId:owned.documentId};
    firstRound.toolCall('call_parallel_first','browser_snapshot',secondTarget,{input:11,output:3});
    const firstFinal=await fixture.waitFor(4);
    const refusedText = toolContext(firstFinal, first);
    assert.match(refusedText, new RegExp(denied));
    assert.equal(refusedText.includes(heading), false);
    await streaming(page, second);

    secondTabs.toolCall('call_parallel_second','browser_snapshot',secondTarget,{input:23,output:5});
    const secondFinal=await fixture.waitFor(5);
    const observed = JSON.parse(toolContext(secondFinal, second));
    assert.equal(observed.url, url);
    assert.equal(observed.title, fixtureTitle);
    assert.ok(observed.items.some(item => item.role === 'heading' && item.name === heading));

    await openChat(page, first);
    await waitForNativeTab(app, url, nativeId);
    await streaming(page, first);

    secondFinal.reply(second.reply, { input: 29, output: 11 });
    firstFinal.reply(first.reply, { input: 17, output: 7 });
    await verifyCompleted(page, first);
    await openChat(page, second);
    await verifyCompleted(page, second);

    await closeApp(app);
    app = undefined;
    const reopened = await launch();
    for (const chat of [first, second]) {
      await openChat(reopened, chat);
      await verifyCompleted(reopened, chat);
    }
    const restored = await snapshot(reopened);
    assert.equal(conversation(restored, first).id, firstScope.id);
    assert.equal(conversation(restored, second).id, secondScope.id);
    assert.equal(verifyTurn(restored, first, firstScope.id, 'succeeded'), firstTurn);
    assert.equal(verifyTurn(restored, second, secondScope.id, 'succeeded'), secondTurn);
    assert.equal(fixture.count,5,'Restart should not send any model requests.');
    await resume(reopened, fixture, 6, first, firstFinal.context.filter(item => item.role !== 'system'));
    await resume(reopened, fixture, 7, second, secondFinal.context.filter(item => item.role !== 'system'));
    assert.equal(fixture.count,7);
    console.log('Electron verified concurrent Pi chats, scoped browser access, separate usage and exact Pi transcripts resumed from disk.');
  } finally {
    try { await closeApp(app); }
    finally {
      await fixture?.close();
      if (server.listening) {
        const closed = once(server, 'close');
        server.close();
        server.closeAllConnections();
        await closed;
      }
      if (dirname(root) === base && basename(root).startsWith('pi-pa-desktop-parallel-')) {
        await rm(root, { force: true, recursive: true, maxRetries: 3 });
      }
    }
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
