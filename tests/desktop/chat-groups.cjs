const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdir, mkdtemp, realpath, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const { _electron: electron } = require('playwright-core');
const { createPiFixture } = require('../../spikes/pi/r04.cjs');

const repo = resolve(__dirname, '../..');
const prefix = 'pi-pa-desktop-chat-groups-';
const originalName = 'Группа проверок';
const renamed = 'Проверки в работе';
const prompt = 'PIPA_CHAT_GROUPS_HELD_PROMPT';
const partial = 'PIPA_CHAT_GROUPS_PARTIAL ';
const final = 'PIPA_CHAT_GROUPS_COMPLETE';

function request(page, command) {
  return page.evaluate(input => window.piPa.request(input), command);
}

function sidebar(page) {
  return page.getByRole('complementary', { name: 'Проекты и чаты', exact: true });
}

function activeChat(page, title) {
  return sidebar(page).getByRole('button', { name: title, exact: true }).and(page.locator('[aria-current=true]'));
}

function groupList(page, name) {
  return sidebar(page).getByRole('list', { name, exact: true });
}

async function openProject(app, page, folder) {
  await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }); }, folder);
  await sidebar(page).getByRole('button', { name: 'Открыть папку', exact: true }).click();
  await sidebar(page).getByRole('button', { name: basename(folder), exact: true }).and(page.locator('[aria-current=true]')).waitFor();
  const { projects } = await request(page, { type: 'snapshot' });
  const project = projects.find(item => item.title === basename(folder));
  assert.ok(project);
  return project;
}

async function createGroup(page, name, scope = sidebar(page)) {
  await scope.getByRole('button', { name: 'Новая группа', exact: true }).and(page.locator(':enabled')).press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Новая группа', exact: true });
  await dialog.getByRole('textbox', { name: 'Название группы', exact: true }).fill(name);
  await dialog.getByRole('button', { name: 'Создать группу', exact: true }).press('Enter');
  await dialog.waitFor({ state: 'hidden' });
  await scope.getByRole('button', { name, exact: true }).waitFor();
}

async function renameGroup(page, from, to) {
  await sidebar(page).getByRole('button', { name: `Переименовать группу «${from}»`, exact: true }).press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Переименовать группу', exact: true });
  await dialog.getByRole('textbox', { name: 'Название группы', exact: true }).fill(to);
  await dialog.getByRole('button', { name: 'Сохранить', exact: true }).press('Enter');
  await dialog.waitFor({ state: 'hidden' });
  await sidebar(page).getByRole('button', { name: to, exact: true }).waitFor();
}

async function moveChat(page, title, destination) {
  const move=sidebar(page).getByRole('button', { name: `Переместить чат «${title}»`, exact: true });
  await move.locator('svg').waitFor();
  await move.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Переместить чат', exact: true });
  await require('./choose-field.cjs')(dialog.getByRole('combobox', { name: 'Группа назначения', exact: true }), { label: destination });
  await dialog.getByText(title, { exact:true }).waitFor();
  if (process.env.PIPA_EXAMPLE_SHOTS) await dialog.screenshot({path:join(repo,'.npm-cache','move65.png'),animations:'disabled'});
  await dialog.getByRole('button', { name: 'Переместить', exact: true }).press('Enter');
  await dialog.waitFor({ state: 'hidden' });
  await activeChat(page, title).waitFor();
  await page.getByRole('heading', { name: title, exact: true }).waitFor();
}

function historyTurn(page, message, status) {
  const body = page.getByText(message, { exact: true }).and(page.locator('.message-user .message-body'));
  return page.getByRole('list', { name: 'История чата', exact: true }).locator(`.turn[data-status=${status}]`).filter({ has: body });
}

async function closeApp(app) {
  if (!app) return;
  const child = app.process();
  const signal = AbortSignal.timeout(20_000);
  try { await Promise.race([app.close(), once(signal, 'abort').then(() => { throw new Error('Electron quit timed out.'); })]); }
  finally { if (child.exitCode === null && child.signalCode === null) child.kill(); }
}

async function main() {
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, prefix));
  const profile = join(root, 'profile');
  const firstFolder = join(root, 'project-one');
  const secondFolder = join(root, 'project-two');
  let fixture;
  let app;
  let failure;
  async function launch() {
    app = await electron.launch({ executablePath: require('electron'), args: [repo], cwd: repo,
      env: { ...fixture.environment, PIPA_PROFILE_DIR: profile }, timeout: 20_000 });
    const page = await require('./russian-window.cjs')(app);
    page.setDefaultTimeout(13_000);
    return page;
  }

  try {
    await Promise.all([mkdir(firstFolder), mkdir(secondFolder)]);
    fixture = await createPiFixture(root);
    let page = await launch();
    const first = await openProject(app, page, firstFolder);
    await sidebar(page).getByRole('button', { name: 'Новый чат', exact: true }).click();
    await page.getByRole('heading', { name: 'Чат 1', exact: true }).waitFor();
    const { conversations } = await request(page, { type: 'snapshot' });
    const chat = conversations.find(item => item.projectId === first.id);
    assert.ok(chat);
    assert.deepEqual(await request(page, { type: 'chat.group.list', projectId: first.id }),
      { kind: 'chat_groups', projectId: first.id, groups: [], placements: [] });
    await createGroup(page, originalName);

    await page.getByRole('textbox', { name: 'Сообщение для Pi', exact: true }).fill(prompt);
    await page.getByRole('button', { name: 'Отправить', exact: true }).click();
    const call = await fixture.waitFor(1);
    assert.equal(call.users.at(-1), prompt);
    chat.title = prompt;
    call.delta(partial);
    await historyTurn(page, prompt, 'running').locator('.message-agent .message-body')
      .and(page.getByText(partial.trim(), { exact: true })).waitFor();
    const before = (await request(page, { type: 'snapshot', conversationId: chat.id })).turns[0];
    await moveChat(page, chat.title, originalName);
    await groupList(page, originalName).getByRole('button', { name: chat.title, exact: true }).and(page.locator('[aria-current=true]')).waitFor();
    const moved = (await request(page, { type: 'snapshot', conversationId: chat.id })).turns[0];
    assert.deepEqual([moved.id, moved.conversationId, moved.status], [before.id, chat.id, 'running']);
    assert.equal(fixture.count, 1);
    call.reply(final);
    await historyTurn(page, prompt, 'succeeded').waitFor();
    assert.equal(await historyTurn(page, prompt, 'succeeded').locator('.message-agent .message-body').textContent(), partial + final);

    await renameGroup(page, originalName, renamed);
    const group = sidebar(page).getByRole('button', { name: renamed, exact: true });
    await group.press('Enter');
    assert.equal(await group.getAttribute('aria-expanded'), 'false');
    await group.press('Enter');
    assert.equal(await group.getAttribute('aria-expanded'), 'true');
    await groupList(page, renamed).getByRole('button', { name: chat.title, exact: true }).waitFor();
    const saved = await request(page, { type: 'chat.group.list', projectId: first.id });
    assert.deepEqual(saved.groups.map(item => [item.name, item.version]), [[renamed, 2]]);
    assert.deepEqual(saved.placements, [{ conversationId: chat.id, groupId: saved.groups[0].id, version: 1 }]);

    const second = await openProject(app, page, secondFolder);
    // Both projects can stay expanded. Scope the check to the new project.
    const secondRow = sidebar(page).locator('.project-list > li').filter({has:page.getByRole('button',{name:second.title,exact:true})});
    assert.equal(await secondRow.getByRole('button', { name: renamed, exact: true }).count(), 0);
    await sidebar(page).getByRole('button', { name: 'Новый чат', exact: true }).click();
    await secondRow.getByRole('button', {name:'Чат 1',exact:true}).waitFor();
    await createGroup(page, renamed, secondRow);
    const separate = await request(page, { type: 'chat.group.list', projectId: second.id });
    assert.notEqual(separate.groups[0].id, saved.groups[0].id);
    assert.deepEqual(separate.placements, []);
    await closeApp(app);
    app = undefined;
    page = await launch();
    await sidebar(page).getByRole('button', {name:second.title,exact:true}).click();
    await sidebar(page).getByRole('button', { name: first.title, exact: true }).click();
    await groupList(page, renamed).getByRole('button', { name: chat.title, exact: true }).click();
    await activeChat(page, chat.title).waitFor();
    await historyTurn(page, prompt, 'succeeded').waitFor();
    assert.deepEqual(await request(page, { type: 'chat.group.list', projectId: first.id }), saved);
    assert.deepEqual(await request(page, { type: 'chat.group.list', projectId: second.id }), separate);
    assert.equal(fixture.count, 1);

    await moveChat(page, chat.title, 'Без группы');
    assert.equal(await groupList(page, renamed).getByRole('button', { name: chat.title, exact: true }).count(), 0);
    const cleared = await request(page, { type: 'chat.group.list', projectId: first.id });
    assert.deepEqual(cleared.placements, [{ conversationId: chat.id, groupId: null, version: 2 }]);
    assert.equal(fixture.count, 1);
    console.log('Electron verified keyboard chat groups, a move during one live Pi turn, cross-project isolation, and persistence after restart.');
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try { await closeApp(app); }
    finally {
      await fixture?.close();
      const target = await realpath(root);
      assert.equal(dirname(target), base);
      assert.ok(basename(target).startsWith(prefix));
      try { await rm(target, { force: true, recursive: true, maxRetries: 3 }); }
      catch (error) {
        if (!failure) throw error;
        console.error('Could not remove the temporary chat group profile.', error.code);
      }
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
