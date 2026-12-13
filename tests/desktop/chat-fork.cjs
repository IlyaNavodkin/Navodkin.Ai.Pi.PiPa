const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdir, mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const { _electron: electron } = require('playwright-core');
const { createPiFixture, fixtureModels } = require('../../spikes/pi/r04.cjs');

const repo = resolve(__dirname, '../..');
const common = { prompt: 'PIPA_FORK_SHARED_CONTEXT', reply: 'PIPA_FORK_SHARED_ANSWER' };
const originalOnly = { prompt: 'PIPA_FORK_ORIGINAL_ONLY', reply: 'PIPA_FORK_ORIGINAL_ANSWER' };
const branchedOnly = { prompt: 'PIPA_FORK_BRANCH_ONLY', reply: 'PIPA_FORK_BRANCH_ANSWER' };
const originalNext = { prompt: 'PIPA_FORK_ORIGINAL_NEXT', reply: 'PIPA_FORK_ORIGINAL_NEXT_ANSWER' };
const reopenedOriginal = { prompt: 'PIPA_FORK_REOPENED_ORIGINAL', reply: 'PIPA_FORK_REOPENED_ORIGINAL_ANSWER' };
const reopenedBranch = { prompt: 'PIPA_FORK_REOPENED_BRANCH', reply: 'PIPA_FORK_REOPENED_BRANCH_ANSWER' };

function history(page) {
  return page.getByRole('list', { name: 'История чата', exact: true });
}

function row(page, message) {
  const prompt = page.getByText(message.prompt, { exact: true }).and(page.locator('.message-user .message-body'));
  return history(page).locator('.turn').filter({ has: prompt });
}

function draft(page) {
  return page.getByRole('textbox', { name: 'Сообщение для Pi', exact: true });
}

async function openChat(page, chat) {
  const button = page.getByRole('button', { name: chat.title, exact: true });
  await button.click();
  await button.and(page.locator('[aria-current=true]')).waitFor();
  await page.getByRole('heading', { name: chat.title, exact: true }).waitFor();
}

async function submit(page, text) {
  await draft(page).fill(text);
  await page.getByRole('button', { name: 'Отправить', exact: true }).click();
}

function verifyWire(call, context, pending) {
  const expected = context.flatMap(message => [
    { role: 'user', text: message.prompt },
    { role: 'assistant', text: message.reply },
  ]);
  expected.push({ role: 'user', text: pending.prompt });
  assert.deepEqual(call.context.filter(message => message.role !== 'system'), expected);
  assert.equal(call.model, fixtureModels.model);
}

async function verifyHistory(page, expected) {
  for (const message of expected) {
    const completed = row(page, message).and(page.locator('[data-status=succeeded]'));
    await completed.waitFor();
    assert.equal(await completed.locator('.message-agent .message-body').textContent(), message.reply);
  }
  assert.deepEqual(await history(page).locator('.turn .message-user .message-body').allTextContents(),
    expected.map(message => message.prompt));
}

function snapshot(page) {
  return page.evaluate(() => window.piPa.request({ type: 'snapshot' }));
}

function turns(state, chat) {
  return state.turns.filter(turn => turn.conversationId === chat.id);
}

async function send(page, fixture, index, context, next) {
  await submit(page, next.prompt);
  const call = await fixture.waitFor(index);
  verifyWire(call, context, next);
  call.reply(next.reply);
  await verifyHistory(page, [...context, next]);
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
  const root = await mkdtemp(join(base, 'pi-pa-desktop-chat-fork-'));
  const profile = join(root, 'profile');
  const project = join(root, 'project');
  let fixture;
  let app;
  async function launch() {
    app = await electron.launch({
      executablePath: require('electron'), args: [repo], cwd: repo,
      env: { ...fixture.environment, PIPA_PROFILE_DIR: profile }, timeout: 20_000,
    });
    const page = await require('./russian-window.cjs')(app);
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
    await page.getByRole('button', { name: 'Новый чат', exact: true }).click();
    await page.getByRole('heading', { name: 'Чат 1', exact: true }).waitFor();
    const fork = page.getByRole('button', { name: 'Создать ветку', exact: true });
    assert.equal(await fork.isDisabled(), true);
    await submit(page, common.prompt);
    const initial = await fixture.waitFor(1);
    verifyWire(initial, [], common);
    await row(page, common).and(page.locator('[data-status=running]')).waitFor();
    assert.equal(await fork.isDisabled(), true);
    initial.reply(common.reply);
    await verifyHistory(page, [common]);

    const before = await snapshot(page);
    assert.equal(before.conversations.length, 1);
    const [original] = before.conversations;
    await draft(page).fill(originalOnly.prompt);
    await fork.click();
    const success = page.getByRole('status').and(page.getByText('Ветка создана.', { exact: true }));
    await success.waitFor();
    assert.equal(fixture.count, 1, 'Creating a branch must not invoke a model.');
    const after = await snapshot(page);
    assert.equal(after.conversations.length, 2);
    const branch = after.conversations.find(chat => chat.id !== original.id);
    assert.equal(branch.projectId, original.projectId);
    assert.notEqual(branch.title, original.title);
    await page.getByRole('heading', { name: branch.title, exact: true }).waitFor();
    await verifyHistory(page, [common]);
    assert.equal(await draft(page).inputValue(), '');
    assert.deepEqual(turns(after, original), turns(before, original));
    const [sourceTurn] = turns(after, original);
    const [copiedTurn] = turns(after, branch);
    assert.notEqual(copiedTurn.id, sourceTurn.id);
    // Imported history gets its own sequence. A branch cannot reuse the source SDK checkpoint.
    const {feed,rewindable,historySeq,...shared}=sourceTurn;
    assert.ok(feed.length && rewindable);
    assert.ok(copiedTurn.historySeq > historySeq);
    assert.deepEqual(copiedTurn, { ...shared, id: copiedTurn.id, conversationId: branch.id, historySeq:copiedTurn.historySeq });

    await openChat(page, original);
    assert.equal(await draft(page).inputValue(), originalOnly.prompt);
    await send(page, fixture, 2, [common], originalOnly);
    await openChat(page, branch);
    await verifyHistory(page, [common]);
    await send(page, fixture, 3, [common], branchedOnly);
    await openChat(page, original);
    await send(page, fixture, 4, [common, originalOnly], originalNext);

    const persisted = await snapshot(page);
    await closeApp(app);
    app = undefined;
    const reopened = await launch();
    await openChat(reopened, original);
    await verifyHistory(reopened, [common, originalOnly, originalNext]);
    await openChat(reopened, branch);
    await verifyHistory(reopened, [common, branchedOnly]);
    const restored = await snapshot(reopened);
    assert.deepEqual(restored.conversations, persisted.conversations);
    assert.deepEqual(restored.turns, persisted.turns);
    assert.equal(fixture.count, 4, 'Restart should not send any model requests.');

    await send(reopened, fixture, 5, [common, branchedOnly], reopenedBranch);
    await openChat(reopened, original);
    await send(reopened, fixture, 6, [common, originalOnly, originalNext], reopenedOriginal);
    assert.equal(fixture.count, 6);
    console.log('Electron verified chat fork without a model call, isolated Pi histories, and restoration of both branches on restart.');
  } finally {
    try { await closeApp(app); }
    finally {
      await fixture?.close();
      if (dirname(root) === base && basename(root).startsWith('pi-pa-desktop-chat-fork-')) {
        await rm(root, { force: true, recursive: true, maxRetries: 3 });
      }
    }
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
