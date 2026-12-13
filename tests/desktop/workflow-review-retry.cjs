const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { mkdir, mkdtemp, realpath, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, join, relative, resolve } = require('node:path');
const { _electron: electron } = require('playwright-core');
const { createPiFixture } = require('../../spikes/pi/r04.cjs');

const repo = resolve(__dirname, '../..');
const prefix = 'pi-pa-desktop-review-retry-';
const title = 'Три проверки шутки';
const overlapTitle = 'Две проверки с общим автором';
const input = 'Сделайте короткую шутку об умном чайнике.';
const writerTask = 'Напишите реплики умного чайника.';
const middleTask = 'Оформите текущий черновик как короткий диалог.';
const editorTask = 'Оцените текущую версию шутки.';
const firstReviewTask = 'Проверьте замысел шутки.';
const writerInstructions = 'PIPA_REVIEW_RETRY_WRITER_REVISION';
const middleInstructions = 'PIPA_REVIEW_RETRY_MIDDLE_REVISION';
const editorInstructions = 'PIPA_REVIEW_RETRY_EDITOR_REVISION';
const firstReviewInstructions = 'PIPA_REVIEW_RETRY_FIRST_REVIEW_REVISION';
const question = 'Утвердить версию после редакторской проверки?';
const overlapQuestion = 'Утвердить версию после обеих серий проверок?';
const approved = 'Принято человеком';
const rejected = 'Отклонено человеком';
const maxAttempts = 3;
const drafts = [
  'Чайник рапортует о готовой воде, а чая всё ещё нет.',
  'Собеседник требует чай. Чайник отправляет его в другой отдел за заваркой.',
  'Использовать офисный ответ чайника: воду вскипятил, чай — к смежникам.',
];
const dialogue = [
  'Чайник сообщил, что вода готова. А чая всё ещё нет.',
  '— Где чай?\n— Вода готова. Заварка в другом отделе.',
  '— Чай готов?\n— Воду вскипятил, задачу закрыл. Чай — к смежникам.',
];
const verdicts = [
  { verdict: 'FAIL', summary: 'Развязка отсутствует', artifacts: [],
    findings: [{ severity: 'high', description: 'Пусть чайник ответит человеку своей репликой.' }] },
  { verdict: 'FAIL', summary: 'Сократите развязку', artifacts: [],
    findings: [{ severity: 'low', description: 'Закончите реплику словами «к смежникам».' }] },
  { verdict: 'PASS', summary: 'Финальная реплика передаёт шутку', artifacts: [], findings: [] },
];
const rawVerdicts = verdicts.map(verdict => JSON.stringify(verdict));
const request = (page, input) => page.evaluate(command => window.piPa.request(command), input);

async function publishAgent(page, name, instructions) {
  const saved = await request(page, { type: 'agent.save', id: randomUUID(), expectedVersion: 0,
    settings: { name, description: '', model: 'default', thinking: 'default', avatar: 'grid', avatarTone: 'iris',
      instructions, piTools: [], mcpTools: [] } });
  const published = await request(page, { type: 'agent.publish', id: saved.id, expectedVersion: saved.draftVersion });
  return published.revisions[0].id;
}

async function publishWorkflow(page, overlapping = false) {
  const name = overlapping ? overlapTitle : title;
  const writer = await publishAgent(page, 'Автор шутки', writerInstructions);
  const middle = await publishAgent(page, 'Автор диалога', middleInstructions);
  const editor = await publishAgent(page, 'Редактор шутки', editorInstructions);
  const firstReview = overlapping && await publishAgent(page, 'Рецензент шутки', firstReviewInstructions);
  const offset = overlapping ? 200 : 0;
  const nodes = [
    { id: 'start', kind: 'start', label: 'Начало', position: { x: 0, y: 120 }, detail: '' },
    { id: 'writer', kind: 'agent', label: 'Автор', position: { x: 200, y: 120 }, detail: writerTask,
      agentRevisionId: writer, resultFormat: 'text' },
    ...(firstReview ? [{ id: 'first_review', kind: 'agent', label: 'Рецензент', position: { x: 400, y: 120 }, detail: firstReviewTask,
      agentRevisionId: firstReview, resultFormat: 'verdict' }] : []),
    { id: 'middle', kind: 'agent', label: 'Диалог', position: { x: 400 + offset, y: 120 }, detail: middleTask,
      agentRevisionId: middle, resultFormat: 'text' },
    { id: 'editor', kind: 'agent', label: 'Редактор', position: { x: 600 + offset, y: 120 }, detail: editorTask,
      agentRevisionId: editor, resultFormat: 'verdict' },
    { id: 'approval', kind: 'approval', label: 'Решение человека', position: { x: 800 + offset, y: 120 },
      detail: overlapping ? overlapQuestion : question },
    { id: 'accepted', kind: 'end', label: approved, position: { x: 1000 + offset, y: 60 }, detail: '' },
    { id: 'rejected', kind: 'end', label: rejected, position: { x: 1000 + offset, y: 180 }, detail: '' },
  ];
  const edges = [
    { id: 'to_writer', source: 'start', target: 'writer', branch: 'next' },
    ...(firstReview ? [{ id: 'to_first_review', source: 'writer', target: 'first_review', branch: 'next' }] : []),
    { id: 'to_middle', source: firstReview ? 'first_review' : 'writer', target: 'middle', branch: 'next' },
    { id: 'to_editor', source: 'middle', target: 'editor', branch: 'next' },
    { id: 'to_approval', source: 'editor', target: 'approval', branch: 'next' },
    { id: 'approve', source: 'approval', target: 'accepted', branch: 'approve' },
    { id: 'reject', source: 'approval', target: 'rejected', branch: 'reject' },
  ];
  const saved = await request(page, { type: 'workflow.save', id: randomUUID(), expectedVersion: 0, graph: { name, nodes, edges } });
  await page.reload();
  await openWorkflow(page, name);
  const attempts = overlapping ? 2 : maxAttempts;
  const expectedPolicies = { editor: { maxAttempts: attempts, reworkNodeId: 'writer' } };
  if (firstReview) {
    const firstDestination = await setReviewCount(page, 'Рецензент', firstReview, attempts);
    assert.equal(await firstDestination.getAttribute('data-selected-value'), 'writer');
    expectedPolicies.first_review = { maxAttempts: attempts, reworkNodeId: 'writer' };
  }
  const destination = await setReviewCount(page, 'Редактор', editor, attempts);
  assert.equal(await destination.getAttribute('data-selected-value'), 'middle');
  const defaultArrow = reviewArrow(page, 'Редактор', 'Диалог');
  const sharedArrow = reviewArrow(page, 'Редактор', 'Автор');
  await dragReviewArrow(page, defaultArrow, 'writer');
  await sharedArrow.waitFor();
  assert.equal(await destination.getAttribute('data-selected-value'), 'writer');
  if (firstReview) {
    const firstArrow = reviewArrow(page, 'Рецензент', 'Автор');
    await assertSeparateHandles(firstArrow, sharedArrow);
    await page.getByRole('button', { name: 'Сохранить черновик', exact: true }).click();
    await page.getByText('Черновик сохранён.', { exact: true }).waitFor();
    const { workflows } = await request(page, { type: 'workflow.list' });
    assertReviewPolicies(workflows.find(workflow => workflow.id === saved.id).draft, expectedPolicies);
    await page.reload();
    await openWorkflow(page, name);
    await assertSeparateHandles(firstArrow, sharedArrow);
    await dragReviewArrow(page, sharedArrow, 'middle');
    await defaultArrow.waitFor();
    await firstArrow.waitFor();
    await dragReviewArrow(page, defaultArrow, 'writer');
    await assertSeparateHandles(firstArrow, sharedArrow);
  }
  await page.getByRole('button', { name: 'Проверить', exact: true }).click();
  const notice = page.locator('.wf-notice');
  await notice.waitFor();
  assert.equal(await notice.textContent(), 'Проверка пройдена.');
  await page.getByRole('button', { name: 'Опубликовать', exact: true }).click();
  await page.getByText('Опубликована ревизия v1.', { exact: true }).waitFor();
  const { workflows } = await request(page, { type: 'workflow.list' });
  const [revision] = workflows.find(workflow => workflow.id === saved.id).revisions;
  const { graph } = await request(page, { type: 'workflow.revision.get', revisionId: revision.id });
  assertReviewPolicies(graph, expectedPolicies);
  assert.deepEqual(graph.edges, edges);
  return revision;
}

function assertReviewPolicies(graph, expected) {
  const policies = Object.fromEntries(graph.nodes.filter(node => node.reviewRetry).map(node => [node.id, node.reviewRetry]));
  assert.deepEqual(policies, expected);
}

async function openWorkflow(page, name) {
  await openScreen(page, 'Схемы');
  await page.locator('.wf-library-entry').filter({ has: page.getByText(name, { exact: true }) }).click();
  await page.getByRole('heading', { name, exact: true }).waitFor();
}

async function setReviewCount(page, label, revisionId, attempts) {
  await page.getByText(label, { exact: true }).and(page.locator('.react-flow__node .wf-step-caption strong')).click();
  await page.getByRole('combobox', { name: 'Ревизия агента', exact: true }).and(page.locator(`[data-selected-value="${revisionId}"]`)).waitFor();
  const count = page.getByRole('combobox', { name: 'Всего попыток проверки', exact: true });
  assert.equal(await count.getAttribute('data-selected-value'), '1');
  await require('./choose-field.cjs')(count, String(attempts));
  return page.getByRole('combobox', { name: 'Шаг доработки при FAIL', exact: true });
}

function reviewArrow(page, reviewer, target) {
  return page.locator(`.react-flow__edge.wf-review-arrow[aria-label="Доработка после FAIL. ${reviewer} → ${target}"]`);
}

async function reviewArrowHandle(arrow) {
  const handle = arrow.locator('.react-flow__edgeupdater-target');
  await handle.waitFor();
  const start = await handle.boundingBox();
  assert.ok(start, 'The return arrow should have a visible drag handle.');
  return { handle, x: start.x + start.width / 2, y: start.y + start.height / 2 };
}

async function assertSeparateHandles(first, second) {
  const [firstHandle, secondHandle] = await Promise.all([reviewArrowHandle(first), reviewArrowHandle(second)]);
  assert.notDeepEqual([firstHandle.x, firstHandle.y], [secondHandle.x, secondHandle.y]);
  for (const { handle, x, y } of [firstHandle, secondHandle]) {
    assert.equal(await handle.evaluate((element, center) => document.elementFromPoint(center.x, center.y) === element, { x, y }), true,
      'Each arrow must be independently reachable by the mouse at its handle.');
  }
}

async function dragReviewArrow(page, arrow, destinationId) {
  const { x, y } = await reviewArrowHandle(arrow);
  await page.mouse.move(x, y);
  await page.mouse.down();
  try {
    await page.mouse.move(x - 24, y + 18, { steps: 4 });
    const target = page.locator(`.react-flow__node[data-id="${destinationId}"] [data-review-retry-target]`);
    await target.waitFor();
    const end = await target.boundingBox();
    assert.ok(end, 'The destination step should have a visible return-arrow input.');
    await page.mouse.move(end.x + end.width / 2, end.y + end.height / 2, { steps: 12 });
  } finally {
    await page.mouse.up();
  }
}

async function openScreen(page, name) {
  const navigation = page.getByRole('navigation', { name: 'Разделы приложения' });
  await navigation.getByRole('button', { name, exact: true }).click();
  await page.getByRole('heading', { name, exact: true }).waitFor();
}

async function startRun(page, revision) {
  await openScreen(page, 'Запуски');
  await page.getByRole('button', { name: 'Новый запуск', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Новый запуск workflow' });
  await require('./choose-field.cjs')(dialog.getByRole('combobox', { name: 'Ревизия схемы', exact: true }), revision.id);
  await dialog.getByRole('textbox', { name: 'Входные данные запуска', exact: true }).fill(input);
  await dialog.getByRole('button', { name: 'Запустить схему', exact: true }).click();
}

async function expectCall(fixture, index, task, instructions) {
  const call = await fixture.waitFor(index);
  assert.equal(call.users.length, 1);
  assert.ok(call.users[0].includes(task));
  assert.ok(call.users[0].includes(input));
  assert.ok(call.context.some(message => message.role !== 'user' && message.text.includes(instructions)));
  return call;
}

function reviewContext(call) {
  const match = call.users[0].match(/Контекст раунда проверки\.[^\n]*\n(\{[^\n]*\})/u);
  return match && JSON.parse(match[1]);
}

function expectRound(call, round, draft, review, attempts = maxAttempts) {
  const context = reviewContext(call);
  assert.ok(context, `Missing round ${round} context in the local Pi request`);
  assert.deepEqual(context, { round, maxAttempts: attempts, draft, ...(review === undefined ? {} : { review }) });
}

async function checkPendingDecision(page, evidenceText, gateQuestion = question) {
  const card = page.getByRole('article').filter({ has: page.getByRole('heading', { name: gateQuestion, exact: true }) });
  await card.getByText('Данные для решения', { exact: true }).click();
  assert.equal(await card.locator('pre').textContent(), evidenceText);
  return card;
}

async function exerciseOverlappingReviews(page, fixture, projectId) {
  const revision = await publishWorkflow(page, true);
  const startingCount = fixture.count;
  await startRun(page, revision);
  const writerDrafts = [
    'Чайник прислал отчёт о работе.',
    'Чайник считает, что заварку должна искать другая служба.',
    'Чайник объявляет, что вопрос передан в соседний отдел.',
    'Чайник объявляет, что вопрос о чае передан смежникам.',
  ];
  const polishedDrafts = [
    '— Где чай?\n— По поводу заварки обратитесь в другую службу.',
    '— Чай готов?\n— Воду вскипятил, задачу закрыл. Чай — к смежникам.',
  ];
  const verdict = (type, summary, finding) => JSON.stringify({ verdict: type, summary, artifacts: [],
    findings: finding ? [{ severity: 'medium', description: finding }] : [] });
  const firstFail = verdict('FAIL', 'Нет проблемы героя', 'Пусть человек ждёт чай, пока чайник подводит итоги.');
  const firstPass = verdict('PASS', 'У героя есть понятная цель');
  const outerFail = verdict('FAIL', 'Мало офисной конкретики', 'Сделайте развязку про перевод задачи в соседний отдел.');
  const renewedFail = verdict('FAIL', 'Нужна точная формулировка', 'Упомяните, что речь идёт именно о чае.');
  const renewedPass = verdict('PASS', 'Предмет разговора ясен');
  const outerPass = verdict('PASS', 'Офисный поворот понятен');
  const plan = [
    { node: 'writer', output: writerDrafts[0] },
    { node: 'first_review', round: 1, draft: writerDrafts[0], output: firstFail },
    { node: 'writer', round: 2, draft: writerDrafts[0], feedback: firstFail, output: writerDrafts[1] },
    { node: 'first_review', round: 2, draft: writerDrafts[1], output: firstPass },
    { node: 'middle', round: 1, draft: writerDrafts[1], output: polishedDrafts[0] },
    { node: 'editor', round: 1, draft: polishedDrafts[0], output: outerFail },
    { node: 'writer', round: 2, draft: polishedDrafts[0], feedback: outerFail, output: writerDrafts[2] },
    { node: 'first_review', round: 1, draft: writerDrafts[2], output: renewedFail },
    { node: 'writer', round: 2, draft: writerDrafts[2], feedback: renewedFail, output: writerDrafts[3] },
    { node: 'first_review', round: 2, draft: writerDrafts[3], output: renewedPass },
    { node: 'middle', round: 2, draft: writerDrafts[3], output: polishedDrafts[1] },
    { node: 'editor', round: 2, draft: polishedDrafts[1], output: outerPass },
  ];
  const roles = {
    writer: [writerTask, writerInstructions], first_review: [firstReviewTask, firstReviewInstructions],
    middle: [middleTask, middleInstructions], editor: [editorTask, editorInstructions],
  };
  for (const [index, step] of plan.entries()) {
    const call = await expectCall(fixture, startingCount + index + 1, ...roles[step.node]);
    if (step.round === undefined) assert.equal(reviewContext(call), null);
    else expectRound(call, step.round, step.draft, step.feedback, 2);
    call.reply(step.output);
  }

  const evidenceText = `Текст для решения:\n${polishedDrafts[1]}\n\nВердикт редактора:\n${outerPass}`;
  await page.getByRole('button', { name: 'Открыть запросы', exact: true }).click();
  const card = await checkPendingDecision(page, evidenceText, overlapQuestion);
  const { runs } = await request(page, { type: 'workflow.run.list', projectId });
  const summary = runs.find(run => run.revisionId === revision.id);
  const pending = await request(page, { type: 'workflow.run.get', runId: summary.id });
  assert.equal(pending.status, 'waiting_approval');
  const visits = pending.activations.filter(step => step.kind === 'agent');
  assert.deepEqual(visits.map(step => [step.nodeId, step.status, step.text]),
    plan.map(step => [step.node, 'succeeded', step.output]));
  assert.equal(new Set(visits.map(step => step.turnId)).size, plan.length);
  assert.equal(pending.approvals.length, 1);
  assert.deepEqual(pending.approvals[0].evidence, { kind: 'agent_text', text: evidenceText, turnId: visits.at(-1).turnId });
  assert.equal(fixture.count, startingCount + plan.length);

  await card.getByRole('button', { name: 'Одобрить', exact: true }).click();
  await page.getByText('Нет ожидающих решений.', { exact: true }).waitFor();
  await openScreen(page, 'Запуски');
  await page.getByRole('list', { name: 'Список запусков', exact: true })
    .getByRole('button', { name: new RegExp(overlapTitle) }).click();
  await page.getByRole('region', { name: 'Ход выполнения', exact: true }).getByText(approved, { exact: true }).waitFor();
  const completed = await request(page, { type: 'workflow.run.get', runId: pending.id });
  assert.equal(completed.status, 'succeeded');
  assert.equal(completed.approvals[0].status, 'approved');
  assert.equal(fixture.count, startingCount + plan.length);
  console.log('Electron verified separate editable arrows sharing one writer, fresh upstream review series, and resumed downstream count.');
}

async function main() {
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, prefix));
  const projectPath = join(root, 'project');
  const profile = join(root, 'profile');
  let app;
  let fixture;
  async function launch() {
    app = await electron.launch({ executablePath: require('electron'), args: [repo], cwd: repo,
      env: { ...fixture.environment, PIPA_PROFILE_DIR: profile }, timeout: 20_000 });
    const page = await require('./workflow-window.cjs')(app);
    page.setDefaultTimeout(13_000);
    return page;
  }
  try {
    await mkdir(projectPath);
    fixture = await createPiFixture(root);
    let page = await launch();
    await app.evaluate(({ dialog }, folder) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] }); }, projectPath);
    await page.getByRole('button', { name: 'Открыть папку' }).click();
    await page.getByRole('button', { name: 'Новый чат', exact: true }).waitFor();
    const { projects: [project] } = await request(page, { type: 'snapshot' });
    const revision = await publishWorkflow(page);
    await startRun(page, revision);

    for (let index = 0; index < drafts.length; index += 1) {
      const round = index + 1;
      const write = await expectCall(fixture, index * 3 + 1, writerTask, writerInstructions);
      if (index === 0) assert.equal(reviewContext(write), null);
      else expectRound(write, round, dialogue[index - 1], rawVerdicts[index - 1]);
      write.reply(drafts[index]);

      const edit = await expectCall(fixture, index * 3 + 2, middleTask, middleInstructions);
      expectRound(edit, round, drafts[index]);
      edit.reply(dialogue[index]);

      const review = await expectCall(fixture, index * 3 + 3, editorTask, editorInstructions);
      expectRound(review, round, dialogue[index]);
      assert.deepEqual(await request(page, { type: 'workflow.approval.list', projectId: project.id }), { approvals: [] });
      review.reply(rawVerdicts[index]);
    }

    const evidenceText = `Текст для решения:\n${dialogue[2]}\n\nВердикт редактора:\n${rawVerdicts[2]}`;
    await page.getByRole('button', { name: 'Открыть запросы', exact: true }).click();
    await checkPendingDecision(page, evidenceText);
    const { runs: [summary] } = await request(page, { type: 'workflow.run.list', projectId: project.id });
    const pending = await request(page, { type: 'workflow.run.get', runId: summary.id });
    assert.equal(pending.status, 'waiting_approval');
    assert.equal(pending.revisionId, revision.id);
    assert.deepEqual(pending.activations.map(step => [step.nodeId, step.visitNumber ?? 1, step.status]), [
      ['start', 1, 'succeeded'], ['writer', 1, 'succeeded'], ['middle', 1, 'succeeded'], ['editor', 1, 'succeeded'],
      ['writer', 2, 'succeeded'], ['middle', 2, 'succeeded'], ['editor', 2, 'succeeded'],
      ['writer', 3, 'succeeded'], ['middle', 3, 'succeeded'], ['editor', 3, 'succeeded'], ['approval', 1, 'waiting_approval'],
    ]);
    const visits = pending.activations.filter(step => step.kind === 'agent');
    assert.equal(new Set(visits.map(step => step.turnId)).size, 9);
    const revising = await request(page, { type: 'workflow.attempt.input', runId: pending.id,
      activationId: visits[3].id, turnId: visits[3].turnId });
    assert.deepEqual(revising.sources.map(({kind,turnId,text,visit}) => [kind,turnId,text,visit]), [
      ['draft',visits[1].turnId,dialogue[0],1], ['review',visits[2].turnId,rawVerdicts[0],1]
    ]);
    assert.ok(visits.every(step => step.attempts.length === 1));
    const reviews = visits.filter(step => step.nodeId === 'editor');
    assert.deepEqual(reviews.map(step => step.result), verdicts.map(value => ({ format: 'verdict', value })));
    assert.equal(pending.approvals.length, 1);
    const [gate] = pending.approvals;
    assert.equal(gate.status, 'pending');
    assert.deepEqual(gate.evidence, { kind: 'agent_text', text: evidenceText, turnId: reviews[2].turnId });
    assert.match(gate.evidenceHash, /^[a-f0-9]{64}$/);
    assert.equal(fixture.count, 9);

    await app.close();
    app = undefined;
    page = await launch();
    await openScreen(page, 'Запросы');
    const card = await checkPendingDecision(page, evidenceText);
    assert.deepEqual(await request(page, { type: 'workflow.run.get', runId: pending.id }), pending);
    await card.getByRole('button', { name: 'Одобрить', exact: true }).click();
    await page.getByText('Нет ожидающих решений.', { exact: true }).waitFor();
    await openScreen(page, 'Запуски');
    const detail = page.getByRole('region', { name: 'Ход выполнения', exact: true });
    await detail.getByText(approved, { exact: true }).waitFor();
    assert.equal(await detail.getByText(rejected, { exact: true }).count(), 0);
    const completed = await request(page, { type: 'workflow.run.get', runId: pending.id });
    assert.equal(completed.status, 'succeeded');
    assert.equal(completed.approvals[0].status, 'approved');
    assert.equal(completed.approvals[0].evidenceHash, gate.evidenceHash);
    assert.equal(fixture.count, 9);
    console.log('Electron verified a retargeted review arrow, exact round input over nine Pi calls, and durable human approval.');
    await exerciseOverlappingReviews(page, fixture, project.id);
  } finally {
    try { await app?.close(); }
    finally {
      await fixture?.close();
      const actual = await realpath(root);
      if (relative(base, dirname(actual)) === '' && basename(actual).startsWith(prefix)) {
        await rm(actual, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
