const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdir, mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const { _electron: electron } = require('playwright-core');
const { createPiFixture, fixtureModels } = require('../../spikes/pi/r04.cjs');

const repo = resolve(__dirname, '../..');
const alternate = `${fixtureModels.provider}/${fixtureModels.reasoningModel}`;
const expected = { model: alternate, thinking: 'low' };
const firstChat = 'PIPA_SETTINGS_DEFAULT';
const secondChat = 'PIPA_SETTINGS_OTHER_CHAT';
const alternatePrompt = 'PIPA_SETTINGS_ALTERNATE';

async function openChat(page, title) {
  await page.getByRole('button', { name: title, exact: true }).click();
  await page.getByRole('heading', { name: title, exact: true }).waitFor();
}

async function readConversation(page, title) {
  return page.evaluate(async (name) => {
    const snapshot = await window.piPa.request({ type: 'snapshot' });
    return snapshot.conversations.find((conversation) => conversation.title === name);
  }, title);
}

async function openSettings(page) {
  const tool = page.getByRole('button', { name: 'Модель и рассуждение', exact: true });
  if (await tool.getAttribute('aria-expanded') !== 'true') await tool.click();
  const form = page.getByRole('form', { name: 'Настройки модели чата' });
  await form.waitFor();
  return form;
}

function historyRow(page, text) {
  const prompt = page.getByText(text, { exact: true }).and(page.locator('.message-user .message-body'));
  return page.getByRole('list', { name: 'История чата' }).locator('.turn').filter({ has: prompt });
}

async function prompt(page, fixture, index, text, model, thinking) {
  await page.getByRole('textbox', { name: 'Сообщение для Pi' }).fill(text);
  await page.getByRole('button', { name: 'Отправить', exact: true }).click();
  const call = await fixture.waitFor(index);
  assert.equal(call.users.at(-1), text);
  assert.equal(call.model, model);
  assert.equal(call.reasoningEffort, thinking);
  if(index===2){
    const block=historyRow(page,text).locator('[data-feed=thinking]');
    call.thinking('Сравниваю варианты');
    await block.locator('.pp-thinking-text').filter({hasText:'Сравниваю варианты'}).waitFor();
    assert.equal(await block.getByRole('button').getAttribute('aria-expanded'),'true');
    call.thinking(' и проверяю условия.');
    await block.locator('.pp-thinking-text').filter({hasText:'Сравниваю варианты и проверяю условия.'}).waitFor();
    assert.equal(await historyRow(page,text).locator('[data-feed=text]').count(),0);
  }
  call.reply(`FIXTURE_ANSWER_${index}`);
  const completed = historyRow(page, text).and(page.locator('[data-status="succeeded"]'));
  await completed.waitFor();
  assert.equal(await completed.locator('.message-agent .message-body').textContent(), `FIXTURE_ANSWER_${index}`);
  const reasoning=completed.locator('[data-feed=thinking]');
  assert.equal(await reasoning.count(),index===2?1:0);
  if(index===2){
    const toggle=reasoning.getByRole('button',{name:'Рассуждение Pi',exact:true});
    assert.equal(await toggle.getAttribute('aria-expanded'),'false');
    await toggle.press('Enter');
    assert.equal(await reasoning.locator('.pp-thinking-text').textContent(),'Сравниваю варианты и проверяю условия.');
  }
}

async function verifyApplied(page) {
  const conversation = await readConversation(page, firstChat);
  assert.ok(conversation?.config?.version>=2);
  assert.deepEqual(conversation.config,{...expected,version:conversation.config.version});
  assert.deepEqual(conversation.appliedConfig,conversation.config);
  const form = await openSettings(page);
  await form.locator('.pp-depth-head').filter({ hasText: /R04 reasoning test model/ }).waitFor();
  const text = await form.innerText();
  assert.equal(text.match(/R04 reasoning test model/g)?.length,1);
  assert.doesNotMatch(text,/Сохранено|Последнее подтверждение|Подтверждено Pi|Ожидает применения/);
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
  const root = await mkdtemp(join(base, 'pi-pa-desktop-settings-'));
  const profile = join(root, 'profile');
  const project = join(root, 'project');
  const configured = process.argv[2] === '--measure-configured';
  const benchmark = configured || process.argv[2] === '--measure' ? resolve(process.argv[3]) : undefined;
  const packaged = process.argv[2] === '--app' ? resolve(process.argv[3]) : benchmark;
  let fixture;
  let app;
  async function launch() {
    app = await electron.launch({
      executablePath: packaged ?? require('electron'), args: packaged ? [] : [repo], cwd: packaged ? dirname(packaged) : repo,
      env: { ...(configured ? process.env : fixture.environment), PIPA_PROFILE_DIR: profile }, timeout: 20_000,
    });
    const page = await require('./russian-window.cjs')(app);
    page.setDefaultTimeout(12_000);
    return page;
  }

  try {
    if (!configured) fixture = await createPiFixture(root);
    await mkdir(project);
    const start = performance.now();
    const page = await launch();
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, project);
    await page.getByRole('button', { name: 'Открыть папку' }).click();
    await page.setViewportSize({width:1920,height:1080});
    for (const title of ['Чат 1', 'Чат 2']) {
      await page.getByRole('button', { name: 'Новый чат' }).click();
      await page.getByRole('heading', { name: title, exact: true }).waitFor();
    }
    await openChat(page, 'Чат 1');
    for (const pass of ['first', 'repeat']) {
      const elapsed = await page.evaluate(async () => {
        const start = performance.now();
        document.querySelector('.pipa-model-open').click();
        while (!document.querySelector('.chat-settings [data-model-id]')) {
          if (document.querySelector('.chat-settings [role=alert]') || performance.now()-start>12000)
            throw new Error('Model picker did not become ready');
          await new Promise(requestAnimationFrame);
        }
        return Math.round(performance.now()-start);
      });
      console.log('Model picker', pass, elapsed, 'ms, since launch', Math.round(performance.now()-start), 'ms');
      await page.keyboard.press('Escape');
      await page.locator('.chat-settings').waitFor({state:'detached'});
    }
    if (benchmark) {
      if (fixture) assert.equal(fixture.count, 0);
      return;
    }
    await prompt(page, fixture, 1, firstChat, fixtureModels.model, undefined);

    const form = await openSettings(page);
    await form.getByPlaceholder('Название модели или провайдер').waitFor();
    assert.equal(await form.locator('.pp-depth-head > svg, .pp-depth-head .dock-icon').count(),0);
    await form.locator('[data-model-id='+JSON.stringify(alternate)+']').click();
    const depth = form.getByRole('slider', { name: 'Глубина рассуждения чата' });
    const track = await depth.boundingBox();
    await depth.click({position:{x:track.width-10,y:track.height/2}});
    assert.equal(await depth.getAttribute('data-level'),'high');
    const stars = form.locator('.pp-depth-fill i');
    const peak = await stars.count();
    assert.ok(peak > 0);
    await page.emulateMedia({reducedMotion:'reduce'});
    assert.equal(await form.locator('.pp-depth-fill').evaluate(el=>el.getAnimations({subtree:true}).length),0);
    await page.emulateMedia({reducedMotion:'no-preference'});
    await depth.press('ArrowLeft');
    assert.ok(await stars.count() < peak);
    await depth.press('End');
    assert.equal(await depth.getAttribute('data-level'),'high');
    await depth.press('Home');
    assert.equal(await depth.getAttribute('data-level'),'default');
    for(let step=0;step<3;step++) await depth.press('ArrowRight');
    assert.equal(await depth.getAttribute('data-level'),'low');
    assert.equal(await form.locator('button[type=submit]').count(),0);
    await page.locator('.chat-heading').click();
    await form.waitFor({state:'detached'});
    await page.locator('.pipa-model-open[aria-busy=false]').waitFor();
    await page.locator('.pipa-model-open[data-ack=confirmed]').waitFor();
    await verifyApplied(page);
    assert.equal(fixture.count, 1, 'Saving settings must not submit a model request.');

    await prompt(page, fixture, 2, alternatePrompt, fixtureModels.reasoningModel, 'low');
    await verifyApplied(page);
    await openChat(page, 'Чат 2');
    const untouched = await readConversation(page, 'Чат 2');
    assert.ok(untouched);
    assert.equal(untouched.config, undefined);
    assert.equal(untouched.appliedConfig, undefined);
    await prompt(page, fixture, 3, secondChat, fixtureModels.model, undefined);

    await closeApp(app);
    app = undefined;
    const reopened = await launch();
    await openChat(reopened, firstChat);
    const startup = await openSettings(reopened);
    const loading = await startup.getAttribute('aria-busy');
    if (loading === 'true') {
      assert.equal(await startup.locator('[role=alert]').count(),0);
    }
    await verifyApplied(reopened);
    await reopened.getByRole('heading',{name:firstChat,exact:true}).click();
    await startup.waitFor({state:'detached'});
    await historyRow(reopened, alternatePrompt).and(reopened.locator('[data-status="succeeded"]')).waitFor();
    const saved=historyRow(reopened,alternatePrompt).locator('[data-feed=thinking]');
    await saved.getByRole('button',{name:'Рассуждение Pi',exact:true}).click();
    assert.equal(await saved.locator('.pp-thinking-text').textContent(),'Сравниваю варианты и проверяю условия.');
    await verifyApplied(reopened);
    assert.equal((await readConversation(reopened, secondChat))?.config, undefined);
    assert.equal(fixture.count, 3, 'Restart must not submit a model request.');
    await prompt(reopened, fixture, 4, 'PIPA_SETTINGS_RESUMED', fixtureModels.reasoningModel, 'low');
    assert.equal(fixture.count, 4);
    console.log('Electron confirmed model/thinking on the live idle session before another prompt, kept the other chat unchanged and restored the applied version.');
  } finally {
    try { await closeApp(app); }
    finally {
      await fixture?.close();
      if (dirname(root) === base && basename(root).startsWith('pi-pa-desktop-settings-')) {
        await rm(root, { force: true, recursive: true, maxRetries: 3 });
      }
    }
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
