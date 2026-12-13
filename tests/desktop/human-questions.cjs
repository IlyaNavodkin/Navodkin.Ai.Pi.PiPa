const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { mkdir, mkdtemp, realpath, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const { _electron: electron } = require('playwright-core');
const { createPiFixture } = require('../../spikes/pi/r04.cjs');

const repo = resolve(__dirname, '../..');
const agentName = 'Агент с вопросами';
const originBeforeSend = 'Чат 1';
const parallelBeforeSend = 'Чат 2';
const initialPrompt = 'PIPA_HUMAN_ASK_ORIGIN';
const originReply = 'PIPA_HUMAN_ORIGIN_ANSWERED';
const otherPrompt = 'PIPA_HUMAN_PARALLEL_ORIGIN';
const otherPartial = 'PIPA_HUMAN_PARALLEL_STREAM ';
const otherDuringQuestion = 'PIPA_HUMAN_PARALLEL_DURING_WAIT ';
const otherReply = 'PIPA_HUMAN_PARALLEL_DONE';
const otherAnswer = otherPartial + otherDuringQuestion + otherReply;
const otherFollowUp = 'PIPA_HUMAN_PARALLEL_FOLLOW_UP';
const otherFollowReply = 'PIPA_HUMAN_PARALLEL_FOLLOW_ANSWER';
const cancelPrompt = 'PIPA_HUMAN_CANCEL_ORIGIN';
const cancelReply = 'PIPA_HUMAN_ORIGIN_CANCELLED';
const firstQuestion = 'Какой вариант выбрать в первом чате?';
const secondQuestion = 'Нужно ли повторять выбор?';
const answer = 'Оставить исходный вариант.\nПроверка точного ответа.';

function request(page, command) {
  return page.evaluate(input => window.piPa.request(input), command);
}

function nav(page) {
  return page.getByRole('navigation', { name: 'Разделы приложения' });
}

async function openChat(page, title) {
  const button = page.getByRole('button', { name: title, exact: true });
  await button.click();
  await button.and(page.locator('[aria-current=true]')).waitFor();
  await page.getByRole('heading', { name: title, exact: true }).waitFor();
}

async function createChats(page) {
  await nav(page).getByRole('button', { name: 'Агенты', exact: true }).click();
  await page.getByRole('button', { name: 'Создать агента', exact: true }).click();
  await page.getByRole('textbox', { name: 'Имя агента', exact: true }).fill(agentName);
  const questions = page.getByRole('checkbox', { name: 'Вопросы пользователю', exact: true });
  assert.equal(await questions.isChecked(), false);
  await questions.check();
  await page.getByRole('button', { name: 'Сохранить черновик', exact: true }).click();
  await page.getByText('Черновик сохранён.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Опубликовать ревизию', exact: true }).click();
  await page.getByText('Ревизия v1 опубликована.', { exact: true }).waitFor();
  await require('./shell-actions.cjs').startAgentChat(page);
  const picker = page.getByRole('dialog', { name: 'Новый чат с агентом', exact: true });
  await picker.getByLabel('Ревизия для чата').selectOption({ label: `${agentName} · v1` });
  await picker.getByRole('button', { name: 'Создать чат', exact: true }).click();
  await page.getByRole('heading', { name: originBeforeSend, exact: true }).waitFor();
  assert.equal(await page.getByRole('button',{name:'Вопросы Pi',exact:true}).count(),0);
  await page.getByRole('button', { name: 'Новый чат', exact: true }).click();
  await page.getByRole('heading', { name: parallelBeforeSend, exact: true }).waitFor();
  // The second chat is a regular Work session with questions enabled.
  assert.equal(await page.getByRole('button',{name:'Вопросы Pi',exact:true}).count(),0);
}

function history(page) {
  return page.getByRole('list', { name: 'История чата', exact: true });
}

function row(page, message) {
  const user = page.getByText(message, { exact: true }).and(page.locator('.message-user .message-body'));
  return history(page).locator('.turn').filter({ has: user });
}

async function submit(page, text) {
  await page.getByRole('textbox', { name: 'Сообщение для Pi', exact: true }).fill(text);
  await page.getByRole('button', { name: 'Отправить', exact: true }).click();
}

// A stream can span multiple adjacent feed entries after reopening a chat.
async function verifyStream(streaming, expected) {
  await streaming.getByText(otherDuringQuestion.trim(), {exact: false}).waitFor();
  assert.equal((await streaming.locator('.message-agent .message-body').allTextContents()).join('').trim(), expected);
}

async function verifyCompleted(page, prompt, output) {
  const completed = row(page, prompt).and(page.locator('[data-status=succeeded]'));
  await completed.waitFor();
  assert.equal((await completed.locator('.message-agent .message-body').allTextContents()).join(''), output);
  return completed;
}

function context(call) {
  return call.context.filter(message => message.role !== 'system');
}

async function openInbox(page) {
  await nav(page).getByRole('button', { name: 'Запросы', exact: true }).click();
  const region = page.getByRole('region', { name: 'Вопросы Pi', exact: true });
  await region.waitFor();
  return region;
}

function questionCard(page, inbox, question) {
  return inbox.getByRole('article', { name: 'Вопрос Pi', exact: true })
    .filter({ has: page.getByText(question, { exact: true }) });
}

async function audit(page, projectId, conversationId) {
  const state = await request(page, { type: 'human.questions.list', projectId, conversationId });
  assert.equal(state.kind, 'human_questions');
  assert.equal(state.truncated, false);
  return state.questions;
}

async function pendingQuestion(page, projectId, conversationId, message, question) {
  const [record, snapshot] = await Promise.all([
    audit(page, projectId).then(questions => questions.find(item => item.question === question)),
    request(page, { type: 'snapshot', conversationId }),
  ]);
  assert.ok(record);
  const turn = snapshot.turns.find(turn => turn.message === message);
  assert.ok(turn);
  assert.equal(turn.status, 'running');
  assert.equal(record.projectId, projectId);
  assert.equal(record.conversationId, conversationId);
  assert.equal(record.turnId, turn.id);
  assert.equal(record.status, 'pending');
  return record;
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
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, 'pi-pa-desktop-human-questions-'));
  const profile = join(root, 'profile');
  const project = join(root, 'project');
  const exe=process.argv.includes('--app')?resolve(process.argv[process.argv.indexOf('--app')+1]):undefined;
  let fixture;
  let app;
  async function launch() {
    app = await electron.launch({
      executablePath: exe??require('electron'), args: exe?[]:[repo], cwd: exe?dirname(exe):repo,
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
    await page.evaluate(()=>{
      window.testCues=[];
      const start=OscillatorNode.prototype.start;
      OscillatorNode.prototype.start=function(at){
        window.testCues.push([this.frequency.value,this.context.state]);
        return start.call(this,at);
      };
    });
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, project);
    await page.getByRole('button', { name: 'Открыть папку' }).click();
    await createChats(page);
    const initial = await request(page, { type: 'snapshot' });
    const originalChat = initial.conversations.find(chat => chat.title === originBeforeSend);
    const otherChat = initial.conversations.find(chat => chat.title === parallelBeforeSend);
    assert.ok(originalChat?.agentRevisionId && otherChat);
    assert.equal(otherChat.agentRevisionId, null);
    assert.notEqual(otherChat.id, originalChat.id);
    assert.equal(otherChat.projectId, originalChat.projectId);
    const { projectId } = originalChat;

    await openChat(page, originBeforeSend);
    await submit(page, initialPrompt);
    const origin = initialPrompt;
    const source = await fixture.waitFor(1);
    assert.deepEqual(context(source), [{ role: 'user', text: initialPrompt }]);
    await openChat(page, parallelBeforeSend);
    await submit(page, otherPrompt);
    const parallel = otherPrompt;
    const other = await fixture.waitFor(2);
    assert.deepEqual(context(other), [{ role: 'user', text: otherPrompt }]);
    other.delta(otherPartial);
    const streaming = row(page, otherPrompt).and(page.locator('[data-status=running]'));
    await streaming.getByText(otherPartial.trim(), { exact: true }).waitFor();

    const choices=['Оставить как есть','Изменить сейчас','Отложить'];
    source.toolCall('call_human_first', 'ask_human', { question: firstQuestion, choices });
    await page.locator('.pp-question').filter({ hasText: firstQuestion }).waitFor();
    assert.equal(await page.locator('.chat-question, .pp-notices [data-tone="questions"]').count(),0);
    await openChat(page, origin);
    const inline = questionCard(page,page.locator('.chat-question'),firstQuestion);
    await inline.getByRole('radio',{name:'Свой ответ'}).waitFor();
    assert.equal(await inline.evaluate(node=>getComputedStyle(node).display),'grid');
    assert.ok((await inline.boundingBox()).y < (await page.locator('form.composer').boundingBox()).y);
    if(process.env.PIPA_QUESTION_SHOT)await page.screenshot({path:join(repo,'.npm-cache','inline-question.png')});
    const inbox = await openInbox(page);
    const first = questionCard(page, inbox, firstQuestion);
    await first.getByText('Ждёт ответа', { exact: true }).waitFor();
    const pending = await pendingQuestion(page, projectId, originalChat.id, initialPrompt, firstQuestion);
    assert.deepEqual(await audit(page, projectId, otherChat.id), []);
    await assert.rejects(request(page, {
      type: 'human.question.decide', questionId: pending.id, conversationId: otherChat.id,
      expectedVersion: pending.version, requestId: randomUUID(), decision: { kind: 'cancel' },
    }), /Вопрос Pi не найден в этом чате/);
    assert.equal(fixture.count, 2, 'The paused tool must wait until a human decides.');
    other.delta(otherDuringQuestion);
    await openChat(page, parallel);
    const ongoingText = (otherPartial + otherDuringQuestion).trim();
    await verifyStream(streaming, ongoingText);
    await openInbox(page);
    await first.getByText('Ждёт ответа', { exact: true }).waitFor();
    assert.deepEqual(pending.choices,choices);
    await page.waitForFunction(()=>window.testCues.length>=6);
    assert.deepEqual(await page.evaluate(()=>window.testCues.slice(0,6).map(([hz,state])=>[Math.round(hz),state])),
      [587,1175,740,1480,880,1760].map(hz=>[hz,'running']));
    assert.equal(await first.getByRole('radio').count(),4);
    await first.getByRole('radio',{name:'Свой ответ'}).check();
    await first.getByRole('textbox', { name: 'Ответ Pi', exact: true }).fill(answer);
    await first.getByRole('button', { name: 'Отправить ответ', exact: true }).click();
    const answered = await fixture.waitFor(3);
    const answeredContext = context(answered);
    assert.deepEqual(answeredContext.map(message => message.role), ['user', 'assistant', 'tool']);
    assert.deepEqual(answered.users, [initialPrompt]);
    assert.deepEqual(JSON.parse(answeredContext[2].text), { outcome: 'answered', answer });
    answered.reply(originReply);
    await first.waitFor({state:'detached'});
    await page.waitForFunction(()=>window.testCues.some(([hz,state])=>hz===784&&state==='running'));
    await openChat(page, origin);
    await page.getByRole('heading', { name: origin, exact: true }).waitFor();
    const originalTurn = await verifyCompleted(page, initialPrompt, originReply);
    const questionTool = originalTurn.locator('[data-feed=tool-result] summary').filter({ has: page.getByText('ask_human', { exact: true }) });
    assert.equal(await questionTool.locator('small').textContent(), 'Готово');

    await openChat(page, parallel);
    await verifyStream(streaming, ongoingText);
    other.reply(otherReply);
    await verifyCompleted(page, otherPrompt, otherAnswer);
    await submit(page, otherFollowUp);
    const otherNext = await fixture.waitFor(4);
    assert.deepEqual(context(otherNext), [
      { role: 'user', text: otherPrompt }, { role: 'assistant', text: otherAnswer },
      { role: 'user', text: otherFollowUp },
    ]);
    otherNext.reply(otherFollowReply);
    await verifyCompleted(page, otherFollowUp, otherFollowReply);

    await openChat(page, origin);
    await submit(page, cancelPrompt);
    const cancelStart = await fixture.waitFor(5);
    const cancelContext = context(cancelStart);
    assert.deepEqual(cancelContext, [
      ...answeredContext, { role: 'assistant', text: originReply }, { role: 'user', text: cancelPrompt },
    ]);
    cancelStart.toolCall('call_human_cancel', 'ask_human', { question: secondQuestion });
    await questionCard(page,page.locator('.chat-question'),secondQuestion).getByRole('textbox').waitFor();
    assert.equal(await page.locator('.pp-notices [data-tone="questions"]').count(),0);
    const cancelInbox = await openInbox(page);
    const second = questionCard(page, cancelInbox, secondQuestion);
    await second.getByText('Ждёт ответа', { exact: true }).waitFor();
    const pendingCancel = await pendingQuestion(page, projectId, originalChat.id, cancelPrompt, secondQuestion);
    assert.notEqual(pendingCancel.id, pending.id);
    await second.getByRole('button', { name: 'Отменить вопрос', exact: true }).click();
    const cancelled = await fixture.waitFor(6);
    const cancelledContext = context(cancelled);
    assert.deepEqual(cancelledContext.slice(0, -2), cancelContext);
    assert.deepEqual(cancelledContext.slice(-2).map(message => message.role), ['assistant', 'tool']);
    assert.deepEqual(JSON.parse(cancelledContext.at(-1).text), { outcome: 'dismissed' });
    cancelled.reply(cancelReply);
    await second.waitFor({state:'detached'});

    const saved = await audit(page, projectId);
    assert.equal(saved.length, 2);
    const resolved = saved.find(record => record.id === pending.id);
    const dismissed = saved.find(record => record.id === pendingCancel.id);
    assert.deepEqual(resolved.choices,choices);
    assert.equal(resolved.status, 'answered');
    assert.ok(resolved.version > pending.version);
    assert.deepEqual(resolved.decision, { kind: 'answer', text: answer });
    assert.equal(dismissed.status, 'cancelled');
    assert.ok(dismissed.version > pendingCancel.version);
    assert.deepEqual(dismissed.decision, { kind: 'cancel' });
    assert.deepEqual(await audit(page, projectId, otherChat.id), []);
    await openChat(page, origin);
    await verifyCompleted(page, cancelPrompt, cancelReply);

    await closeApp(app);
    app = undefined;
    const reopened = await launch();
    const restored = await openInbox(reopened);
    await restored.getByText('Вопросов пока нет.').waitFor();
    assert.equal(await restored.getByRole('article').count(),0);
    assert.deepEqual(await audit(reopened, projectId), saved);
    await openChat(reopened, origin);
    await verifyCompleted(reopened, initialPrompt, originReply);
    await verifyCompleted(reopened, cancelPrompt, cancelReply);
    await openChat(reopened, parallel);
    await verifyCompleted(reopened, otherPrompt, otherAnswer);
    await verifyCompleted(reopened, otherFollowUp, otherFollowReply);
    assert.equal(fixture.count, 6);

    await openChat(reopened, origin);
    const interruptedPrompt = 'PIPA_HUMAN_RESTART_ASK';
    const interruptedQuestion = 'Какой вариант использовать после перезапуска?';
    const continuationReply = 'PIPA_HUMAN_NEW_CHAT_ANSWER';
    await submit(reopened, interruptedPrompt);
    (await fixture.waitFor(7)).toolCall('call_human_restart', 'ask_human', { question: interruptedQuestion });
    const previousInbox = await openInbox(reopened);
    const interrupted = questionCard(reopened, previousInbox, interruptedQuestion);
    await interrupted.getByText('Ждёт ответа', { exact: true }).waitFor();
    const oldQuestion = await pendingQuestion(reopened, projectId, originalChat.id, interruptedPrompt, interruptedQuestion);
    await closeApp(app);
    app = undefined;

    const continued = await launch();
    const continuedInbox = await openInbox(continued);
    await continuedInbox.getByText('Продолжить прерванный разговор').click();
    const recovered = questionCard(continued, continuedInbox, interruptedQuestion);
    await recovered.getByText('Срок ответа истёк', { exact: true }).waitFor();
    assert.equal(fixture.count, 7, 'Restart cannot replay the question or prompt.');
    await recovered.getByRole('button', { name: 'Продолжить в новом чате', exact: true }).click();
    const dialog = continued.getByRole('dialog', { name: 'Продолжение в новом чате', exact: true });
    const confirm = dialog.getByRole('button', { name: 'Подтвердить продолжение', exact: true });
    assert.ok(await confirm.isDisabled());
    await dialog.getByRole('textbox', { name: 'Ответ для нового чата', exact: true }).fill(answer);
    await confirm.click();
    const resumed = await fixture.waitFor(8);
    assert.equal(resumed.users.length, 1);
    assert.ok(resumed.users[0].includes(JSON.stringify({ question: interruptedQuestion, answer })));
    resumed.reply(continuationReply);
    await continued.getByRole('heading', { name: 'Чат 3', exact: true }).waitFor();
    // Markdown renders the continuation instruction and JSON as separate paragraphs.
    const response = history(continued).locator('.turn[data-status=succeeded]');
    await response.waitFor();
    assert.equal(await response.locator('.message-agent .message-body').textContent(), continuationReply);
    const after = await request(continued, { type: 'snapshot' });
    assert.equal(after.turns.find(turn => turn.id === oldQuestion.turnId)?.status, 'interrupted');
    const continuedChat = after.conversations.find(chat => chat.title === 'Чат 3');
    assert.ok(continuedChat && continuedChat.id !== originalChat.id);
    assert.equal(after.turns.find(turn => turn.conversationId === continuedChat.id)?.message, resumed.users[0]);
    assert.equal(continuedChat.agentRevisionId, originalChat.agentRevisionId);
    const recorded = (await audit(continued, projectId)).find(item => item.id === oldQuestion.id);
    assert.equal(recorded.continuation.conversationId, continuedChat.id);
    assert.equal(recorded.status, 'expired');
    assert.equal(fixture.count, 8);
    await openChat(continued, parallel);
    await continued.locator('.pipa-mode-chooser summary').click();
    await continued.getByRole('button',{name:'Ask',exact:true}).click();
    await continued.locator('.pipa-mode-chooser summary').filter({hasText:'Ask'}).waitFor();
    await submit(continued,'Варианты в обычном чате');
    const plainQuestion='Как продолжить?';
    (await fixture.waitFor(9)).toolCall('call_human_plain','ask_human',{question:plainQuestion,choices});
    const card=questionCard(continued,continued.locator('.chat-question'),plainQuestion);
    await card.waitFor();
    assert.equal(await card.getByRole('radio').count(),4);
    await card.getByRole('radio',{name:choices[1]}).check();
    assert.equal(fixture.count,9);
    await card.getByRole('button',{name:'Отправить ответ'}).click();
    const responseChoice=await fixture.waitFor(10);
    assert.deepEqual(JSON.parse(context(responseChoice).at(-1).text),{outcome:'answered',answer:choices[1]});
    responseChoice.reply('Готово');
    await card.waitFor({state:'detached'});
    const inboxAfter = await openInbox(continued);
    await inboxAfter.getByText('Вопросов пока нет.').waitFor();
    assert.equal(await questionCard(continued,inboxAfter,plainQuestion).count(),0);
    console.log('Electron verified question and completion melodies, three choices and custom text, scoped Pi questions, exact answer, dismissal, concurrent chats, durable audit and explicit restart continuation.');
  } finally {
    try { await closeApp(app); }
    finally {
      await fixture?.close();
      const target = await realpath(root);
      if (dirname(target) === base && basename(target).startsWith('pi-pa-desktop-human-questions-')) {
        await rm(target, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
