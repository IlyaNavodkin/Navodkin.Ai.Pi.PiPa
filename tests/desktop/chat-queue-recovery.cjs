// Real Electron, Core and Pi SDK on a temporary profile with a localhost-only provider.
const assert = require('node:assert/strict');
const { mkdir, mkdtemp, realpath, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { setTimeout: delay } = require('node:timers/promises');
const { _electron } = require('playwright-core');
const { createPiFixture } = require('../../spikes/pi/r04.cjs');

const repo = resolve(__dirname, '../..');
const prefix = 'pi-pa-desktop-queue-recovery-';
const buildEntry = process.env.PIPA_DESKTOP_TEST_DIST
  ? join(resolve(process.env.PIPA_DESKTOP_TEST_DIST), 'apps/desktop/main/index.js') : repo;
const askMessages = ['Ask interrupted', 'Ask queued first', 'Ask queued second'];
const workMessages = ['Work interrupted', 'Work queued first', 'Work queued second'];
const askPartial = 'Ask partial answer';
const workPartial = 'Work partial answer';

const request = (page, command) => page.evaluate(command => window.piPa.request(command), command);
const snapshot = (page, conversationId) => request(page, { type: 'snapshot', conversationId });
const queue = page => page.getByRole('region', { name: 'Очередь сообщений', exact: true });
const notice = page => page.locator('.pp-queue-recovery-notice');
const button = (page, name) => page.getByRole('button', { name, exact: true });

async function selectChat(page, chat) {
  const row = page.locator(`[data-chat-id="${chat.id}"] .chat-button`);
  await row.click();
  await row.and(page.locator('[aria-current=true]')).waitFor();
  await page.locator(`.pipa-mode-chooser summary .pp-mode-dot[data-mode="${chat.mode}"]`).waitFor();
}

async function submit(page, text, queued) {
  await page.getByRole('textbox', { name: 'Сообщение для Pi', exact: true }).fill(text);
  await button(page, queued ? 'В очередь' : 'Отправить').click();
  if (queued) await queue(page).getByText(text, { exact: true }).waitFor();
}

async function waitTurn(page, chat, message, status, answer) {
  const until = Date.now() + 20_000;
  while (Date.now() < until) {
    const state = await snapshot(page, chat.id);
    const turn = state.turns.find(item => item.message === message);
    if (turn?.status === status && (answer === undefined || turn.text === answer)) return turn;
    await delay(50);
  }
  assert.fail(`Turn ${message} did not reach ${status}.`);
}

async function verifyQueue(page, chat, expected) {
  const state = await snapshot(page, chat.id);
  const pending = state.turns.filter(item => item.status === 'queued')
    .sort((left, right) => (left.queue?.position ?? Infinity) - (right.queue?.position ?? Infinity));
  assert.deepEqual(pending.map(item => item.message), expected);
  assert.deepEqual(await queue(page).locator('.pp-queue-text').allTextContents(), expected);
  return pending.map(item => item.id);
}

function loseWorker(profile, app, chat, activeTurn) {
  // The profile is created by this test, and the PID is recorded by Core when it
  // starts this specific conversation's SDK worker. We verify the running,
  // dispatched turn in the same read-only database before stopping that PID.
  const db = new DatabaseSync(join(profile, 'state.sqlite'), { readOnly: true });
  try {
    const owner = db.prepare('SELECT worker_state, worker_pid FROM chat_queue_recovery WHERE conversation_id=?').get(chat.id);
    const running = db.prepare('SELECT status, dispatched, conversation_id FROM turns WHERE id=?').get(activeTurn.id);
    assert.equal(running.conversation_id, chat.id);
    assert.equal(running.status, 'running');
    assert.equal(running.dispatched, 1);
    assert.equal(owner?.worker_state, 'running');
    const pid = owner.worker_pid;
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    assert.notEqual(pid, process.pid);
    assert.notEqual(pid, app.process().pid);
    assert.doesNotThrow(() => process.kill(pid, 0));
    assert.ok(process.kill(pid, 'SIGKILL'));
  } finally { db.close(); }
}

async function main() {
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, prefix));
  const profile = join(root, 'profile');
  const project = join(root, 'project');
  const errors = [];
  let app, fixture;
  let index = 0;
  const dispatched = [];

  async function launch() {
    app = await _electron.launch({ executablePath: require('electron'), args: [buildEntry], cwd: repo,
      env: { ...fixture.environment, PIPA_PROFILE_DIR: profile }, timeout: 20_000 });
    const page = await require('./workflow-window.cjs')(app);
    page.setDefaultTimeout(20_000);
    page.on('pageerror', failure => errors.push(failure.message));
    return page;
  }

  async function modelCall(expected) {
    const call = await fixture.waitFor(++index);
    assert.equal(call.users.at(-1), expected);
    dispatched.push(expected);
    return call;
  }

  async function interrupt(page, chat, messages, partial) {
    await selectChat(page, chat);
    await submit(page, messages[0], false);
    const call = await modelCall(messages[0]);
    call.delta(partial);
    const active = await waitTurn(page, chat, messages[0], 'running', partial);
    await page.locator(`.turn[data-turn-id="${active.id}"] .message-agent .message-body`)
      .filter({ hasText: partial }).waitFor();
    await submit(page, messages[1], true);
    await submit(page, messages[2], true);
    const queued = await verifyQueue(page, chat, messages.slice(1));
    assert.equal(fixture.count, index);
    loseWorker(profile, app, chat, active);
    await waitTurn(page, chat, messages[0], 'interrupted', partial);
    return { active, queued };
  }

  async function finishQueue(page, chat, messages, saved, partial) {
    for (const [position, message] of messages.slice(1).entries()) {
      const call = await modelCall(message);
      const running = await waitTurn(page, chat, message, 'running');
      assert.equal(running.id, saved.queued[position]);
      call.reply(`Completed ${message}`);
      await waitTurn(page, chat, message, 'succeeded', `Completed ${message}`);
    }
    const state = await snapshot(page, chat.id);
    assert.deepEqual(state.turns.map(item => item.message), messages);
    assert.deepEqual(state.turns.map(item => item.status), ['interrupted', 'succeeded', 'succeeded']);
    assert.equal(state.turns[0].id, saved.active.id);
    assert.equal(state.turns[0].text, partial);
    assert.equal(state.conversations.find(item => item.id === chat.id).queueRecovery, undefined);
    await notice(page).waitFor({ state: 'hidden' });
    await queue(page).waitFor({ state: 'hidden' });
    await page.locator(`.turn[data-turn-id="${saved.active.id}"][data-status="interrupted"]`).waitFor();
  }

  try {
    await mkdir(project);
    fixture = await createPiFixture(root);
    let page = await launch();
    await app.evaluate(({ dialog }, folder) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] }); }, project);
    await button(page, 'Открыть папку').click();
    await button(page, 'Новый чат').waitFor();
    const [opened] = (await request(page, { type: 'snapshot' })).projects;
    assert.ok(opened);
    const ask = await request(page, { type: 'conversation.create', projectId: opened.id, mode: 'ask' });
    const work = await request(page, { type: 'conversation.create', projectId: opened.id, mode: 'work' });
    await page.reload();

    const interruptedAsk = await interrupt(page, ask, askMessages, askPartial);
    await finishQueue(page, ask, askMessages, interruptedAsk, askPartial);
    console.log('Ask: automatically continued both queued messages after worker loss.');

    const interruptedWork = await interrupt(page, work, workMessages, workPartial);
    await notice(page).getByRole('status').getByText('Очередь ждёт проверки.', { exact: true }).waitFor();
    await notice(page).getByRole('button', { name: 'Продолжить очередь', exact: true }).waitFor();
    const pending = await snapshot(page, work.id);
    const review = pending.conversations.find(item => item.id === work.id).queueRecovery;
    assert.deepEqual(review, { turnIds: [interruptedWork.active.id], worker: 'stopped' });
    assert.equal(fixture.count, 4);
    assert.deepEqual(await verifyQueue(page, work, workMessages.slice(1)), interruptedWork.queued);

    await app.close();
    app = undefined;
    page = await launch();
    await selectChat(page, work);
    await notice(page).getByText('Очередь ждёт проверки.', { exact: true }).waitFor();
    const restored = await snapshot(page, work.id);
    assert.deepEqual(restored.conversations.find(item => item.id === work.id).queueRecovery, review);
    assert.deepEqual(await verifyQueue(page, work, workMessages.slice(1)), interruptedWork.queued);
    assert.equal(fixture.count, 4);
    const directSendButtons = queue(page).getByRole('button', { name: 'Отправить', exact: true });
    assert.equal(await directSendButtons.count(), 2);
    for (const item of await directSendButtons.all()) assert.equal(await item.isDisabled(), true);

    await notice(page).getByRole('button', { name: 'Продолжить очередь', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Восстановление очереди', exact: true });
    await dialog.waitFor();
    const confirm = dialog.getByRole('button', { name: 'Продолжить очередь', exact: true });
    assert.equal(await confirm.isDisabled(), true);
    await dialog.getByRole('checkbox', { name: 'Я проверил последствия прерванных действий.', exact: true }).check();
    await confirm.click();
    await dialog.waitFor({ state: 'hidden' });
    await finishQueue(page, work, workMessages, interruptedWork, workPartial);
    assert.deepEqual(dispatched, [...askMessages, ...workMessages]);
    assert.equal(fixture.count, 6);
    assert.deepEqual(errors, []);
    console.log('Work: review survived restart, UI confirmation resumed both queued messages in order, and neither interrupted turn was sent again.');
  } finally {
    const child = app?.process();
    try { await app?.close(); }
    finally {
      if (child && child.exitCode === null && child.signalCode === null) child.kill();
      await fixture?.close();
      assert.equal(dirname(root), base);
      assert.ok(basename(root).startsWith(prefix));
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
