const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { mkdir, mkdtemp, readFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const { _electron: electron } = require('playwright-core');
const { createPiFixture } = require('../../spikes/pi/r04.cjs');

const repo = resolve(__dirname, '../..');
const workflowName = 'Подтверждение рабочего запуска';
const input = 'PIPA_WORKFLOW_RUN_INPUT';
const task = 'PIPA_WORKFLOW_RUN_STEP';
const evidence = 'PIPA_WORKFLOW_RUN_EVIDENCE';
const oldInstructions = 'PIPA_WORKFLOW_AGENT_REVISION_ONE';
const newInstructions = 'PIPA_WORKFLOW_AGENT_REVISION_TWO';
const approval = 'Подтвердить локальный результат?';
const oldEnd = 'Одобрено первой ревизией';
const newEnd = 'Одобрено второй ревизией';
const rejectEnd = 'Отклонено человеком';
const pendingNote = 'Проверили дифф локально.\nОжидаем решения по результату.';
const completedNote = 'Зафиксировано итоговое решение.';
const reworkFeedback = 'Проверь результат ещё раз с дополнительным критерием.';
const reworkEvidence = 'PIPA_WORKFLOW_REWORK_EVIDENCE';

function request(page, command) {
  return page.evaluate(input => window.piPa.request(input), command);
}

async function openScreen(page, name) {
  const nav = page.getByRole('navigation', { name: 'Разделы приложения' });
  await nav.getByRole('button', { name, exact: true }).click();
  await page.getByRole('heading', { name, exact: true }).waitFor();
  assert.equal(await page.getByText('Макет', { exact: true }).count(), 0);
}

async function verifyApproval(page) {
  const card = page.getByRole('article').filter({ has: page.getByRole('heading', { name: approval, exact: true }) });
  await card.waitFor();
  await card.getByText('Данные для решения', { exact: true }).click();
  await card.getByText(evidence, { exact: true }).waitFor();
  return card;
}

async function onlyRun(page, revision, projectId) {
  const { runs } = await request(page, { type: 'workflow.run.list', projectId });
  assert.equal(runs.length, 1);
  const [summary] = runs;
  assert.equal(summary.projectId, projectId);
  assert.equal(summary.revisionId, revision.id);
  assert.equal(summary.revisionNumber, revision.number);
  const run = await request(page, { type: 'workflow.run.get', runId: summary.id });
  assert.equal(run.input, input);
  return run;
}

function runStatus(detail, label) {
  return detail.getByRole('status').and(detail.getByText(label, { exact: true }));
}

async function postDiscussion(page, body) {
  const discussion = page.getByRole('region', { name: 'Обсуждение запуска', exact: true });
  const editor = discussion.getByRole('textbox', { name: 'Сообщение для обсуждения', exact: true });
  await editor.fill(body);
  await discussion.getByRole('button', { name: 'Добавить сообщение', exact: true }).click();
  await discussion.getByRole('listitem').filter({ hasText: body.replace(/\s+/g, ' ') }).waitFor();
  assert.equal(await editor.inputValue(), '');
  return discussion;
}

async function startRun(page, revision, text) {
  await openScreen(page, 'Запуски');
  await page.getByRole('button', { name: 'Новый запуск', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Новый запуск workflow' });
  await require('./choose-field.cjs')(dialog.getByRole('combobox', { name: 'Ревизия схемы', exact: true }), revision.id);
  await dialog.getByRole('textbox', { name: 'Входные данные запуска', exact: true }).fill(text);
  await dialog.getByRole('button', { name: 'Запустить схему', exact: true }).click();
}

async function pauseAndResume(page, fixture, call, revision, projectId) {
  const detail = page.getByRole('region', { name: 'Ход выполнения' });
  await detail.getByRole('button', { name: 'Приостановить запуск', exact: true }).click();
  await runStatus(detail, 'Пауза после текущего шага').waitFor();
  const pausing = await onlyRun(page, revision, projectId);
  assert.equal(pausing.status, 'pausing');
  assert.equal(pausing.desiredState, 'paused');
  assert.equal(pausing.activations[1].status, 'running');

  call.reply(evidence);
  await runStatus(detail, 'Приостановлен').waitFor();
  const paused = await onlyRun(page, revision, projectId);
  assert.equal(paused.id, pausing.id);
  assert.equal(paused.status, 'paused');
  assert.equal(paused.controlVersion, pausing.controlVersion);
  assert.deepEqual(paused.activations.map(step => [step.nodeId, step.status]), [
    ['start', 'succeeded'], ['agent', 'succeeded'],
  ]);
  assert.equal(paused.activations[1].text, evidence);
  assert.deepEqual(paused.approvals, []);
  assert.deepEqual(await request(page, { type: 'workflow.approval.list', projectId }), { approvals: [] });
  assert.equal(fixture.count, 1);

  await detail.getByRole('button', { name: 'Возобновить запуск', exact: true }).click();
  await runStatus(detail, 'Ждёт решения').waitFor();
  const resumed = await onlyRun(page, revision, projectId);
  assert.equal(resumed.desiredState, 'running');
  assert.equal(resumed.controlVersion, paused.controlVersion + 1);
}

async function cancelActiveRun(page, fixture, revision, completed) {
  const text = 'PIPA_WORKFLOW_CANCEL_ACTIVE';
  await startRun(page, revision, text);
  const call = await fixture.waitFor(2);
  assert.ok(call.users[0]?.includes(text));
  const detail = page.getByRole('region', { name: 'Ход выполнения' });
  await detail.getByRole('button', { name: 'Остановить запуск', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Остановить запуск', exact: true });
  await dialog.getByRole('button', { name: 'Подтвердить остановку', exact: true }).click();
  await runStatus(detail, 'Остановлено').waitFor();
  const { runs } = await request(page, { type: 'workflow.run.list', projectId: completed.projectId });
  assert.equal(runs.length, 2);
  const stopped = runs.find(run => run.id !== completed.id);
  assert.equal(stopped.revisionId, revision.id);
  assert.equal(stopped.status, 'cancelled');
  assert.equal(stopped.desiredState, 'cancelled');
  const run = await request(page, { type: 'workflow.run.get', runId: stopped.id });
  assert.equal(run.input, text);
  assert.deepEqual(run.activations.map(step => [step.nodeId, step.status]), [
    ['start', 'succeeded'], ['agent', 'cancelled'],
  ]);
  assert.deepEqual(run.approvals, []);
  assert.deepEqual(await request(page, { type: 'workflow.run.get', runId: completed.id }), completed);
  assert.equal(fixture.count, 2);
}

async function reworkCompletedRun(app, page, fixture, completed, destination) {
  const detail = page.getByRole('region', { name: 'Ход выполнения', exact: true });
  await page.getByRole('list', { name: 'Список запусков', exact: true })
    .getByRole('button').filter({ has: page.getByText(`${completed.workflowName} · v${completed.revisionNumber}`, { exact: true }) }).click();
  const open = detail.getByRole('button', { name: 'Отправить на доработку', exact: true });
  const dialog = page.getByRole('dialog', { name: 'Отправить на доработку', exact: true });
  await open.click();
  await dialog.getByRole('button', { name: 'Отмена', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(fixture.count, 2);
  await open.click();
  await dialog.getByRole('textbox', { name: 'Обратная связь', exact: true }).fill(reworkFeedback);
  await dialog.getByRole('button', { name: 'Запустить доработку', exact: true }).click();
  const third = await fixture.waitFor(3);
  assert.ok(third.users[0].includes(reworkFeedback));
  assert.ok(third.users[0].includes(input));
  assert.ok(third.users[0].includes(task));
  assert.ok(third.context.some(entry => entry.text.includes(oldInstructions)));
  assert.ok(third.context.every(entry => !entry.text.includes(newInstructions)));
  third.reply(reworkEvidence);
  await runStatus(detail, 'Ждёт решения').waitFor();
  await detail.getByText('История подтверждений', { exact: true }).click();
  await detail.getByText('Заменено доработкой', { exact: true }).waitFor();
  const current = await request(page, { type: 'workflow.run.get', runId: completed.id });
  assert.equal(current.revisionId, completed.revisionId);
  assert.equal(current.rework.feedback, reworkFeedback);
  assert.equal(current.rework.sourceActivationId, completed.activations[1].id);
  assert.equal(current.activations[1].status, 'succeeded');
  assert.equal(current.activations[1].supersededByReworkId, current.rework.id);
  const oldGate = current.approvals.find(item => item.id === completed.approvals[0].id);
  const newGate = current.approvals.find(item => item.status === 'pending');
  assert.equal(oldGate.status, 'approved');
  assert.equal(oldGate.evidenceHash, completed.approvals[0].evidenceHash);
  assert.equal(oldGate.supersededByReworkId, current.rework.id);
  assert.equal(newGate.evidence.text, reworkEvidence);
  assert.notEqual(newGate.evidenceHash, oldGate.evidenceHash);
  const { approvals } = await request(page, { type: 'workflow.approval.list', projectId: completed.projectId });
  assert.deepEqual(approvals.map(item => item.id), [newGate.id]);
  const replacement = current.activations.find(step => step.id === current.rework.replacementActivationId);
  assert.equal(replacement.text, reworkEvidence);
  assert.notEqual(replacement.conversationId, completed.activations[1].conversationId);
  assert.equal(await detail.getByRole('button', { name: 'Отправить на доработку', exact: true }).count(), 0);
  await app.evaluate(({ dialog }, output) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: output });
  }, destination);
  await detail.getByRole('button', { name: 'Экспортировать JSON', exact: true }).click();
  await detail.getByRole('status').and(detail.getByText(/Снимок сохранён в файл/)).waitFor();
  const exported = JSON.parse(await readFile(destination, 'utf8'));
  assert.equal(exported.rework.feedback.text, reworkFeedback);
  assert.equal(exported.approvals.find(item => item.id === oldGate.id).supersededByReworkId, exported.rework.id);
  assert.equal(exported.activations.find(item => item.id === completed.activations[1].id).supersededByReworkId, exported.rework.id);
}

function graph(agentRevisionId, approvedLabel = oldEnd) {
  return {
    name: workflowName,
    nodes: [
      { id: 'start', kind: 'start', label: 'Начало проверки', detail: '', position: { x: 0, y: 120 } },
      {
        id: 'agent', kind: 'agent', label: 'Локальная проверка', detail: task, agentRevisionId, resultFormat: 'text',
        position: { x: 220, y: 120 },
      },
      { id: 'approval', kind: 'approval', label: 'Решение человека', detail: approval, position: { x: 440, y: 120 } },
      { id: 'approved', kind: 'end', label: approvedLabel, detail: '', position: { x: 660, y: 0 } },
      { id: 'rejected', kind: 'end', label: rejectEnd, detail: '', position: { x: 660, y: 240 } },
    ],
    edges: [
      { id: 'begin', source: 'start', target: 'agent', branch: 'next' },
      { id: 'ask', source: 'agent', target: 'approval', branch: 'next' },
      { id: 'approve', source: 'approval', target: 'approved', branch: 'approve' },
      { id: 'reject', source: 'approval', target: 'rejected', branch: 'reject' },
    ],
  };
}

async function publishWorkflow(page, id, expectedVersion, draft) {
  const saved = await request(page, { type: 'workflow.save', id, expectedVersion, graph: draft });
  return request(page, { type: 'workflow.publish', id, expectedVersion: saved.draftVersion });
}

async function seed(page) {
  const id = randomUUID();
  const settings = {
    name: 'Агент локального запуска', description: '', model: 'default', thinking: 'default',
    avatar: 'initials', avatarTone: 'fern', instructions: oldInstructions, piTools: [], mcpTools: [],
  };
  const saved = await request(page, { type: 'agent.save', id, expectedVersion: 0, settings });
  const published = await request(page, { type: 'agent.publish', id, expectedVersion: saved.draftVersion });
  const initialAgent = published.revisions.at(-1);
  const workflow = await publishWorkflow(page, randomUUID(), 0, graph(initialAgent.id));

  const updated = await request(page, {
    type: 'agent.save', id, expectedVersion: published.draftVersion,
    settings: { ...settings, instructions: newInstructions },
  });
  const latest = await request(page, { type: 'agent.publish', id, expectedVersion: updated.draftVersion });
  const latestAgent = latest.revisions.at(-1);
  assert.notEqual(latestAgent.id, initialAgent.id);
  return { workflow, latestAgent };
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
  const root = await mkdtemp(join(base, 'pi-pa-desktop-workflow-run-'));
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
    await page.getByRole('button', { name: 'Новый чат', exact: true }).waitFor({ state: 'visible' });
    const { workflow, latestAgent } = await seed(page);
    const { projects } = await request(page, { type: 'snapshot' });
    assert.equal(projects.length, 1);
    const projectId = projects[0].id;
    const firstRevision = workflow.revisions[0];
    await startRun(page, firstRevision, input);
    const call = await fixture.waitFor(1);
    assert.equal(call.users.length, 1);
    assert.ok(call.users[0].includes(input), 'Pi should see the exact run input.');
    assert.ok(call.users[0].includes(task), 'Pi should see the task from the pinned node.');
    const prompt = call.context.map(message => message.text).join('\n');
    assert.ok(prompt.includes(oldInstructions), 'Pi should see the pinned agent revision instructions.');
    assert.equal(prompt.includes(newInstructions), false);
    await pauseAndResume(page, fixture, call, firstRevision, projectId);
    await postDiscussion(page, pendingNote);
    assert.equal(fixture.count, 1, 'Posting a run note must not contact Pi.');
    await page.getByRole('button', { name: 'Открыть запросы', exact: true }).click();
    await verifyApproval(page);
    const pending = await onlyRun(page, firstRevision, projectId);
    assert.equal(pending.status, 'waiting_approval');
    assert.deepEqual(pending.activations.map(step => [step.nodeId, step.status]), [
      ['start', 'succeeded'], ['agent', 'succeeded'], ['approval', 'waiting_approval'],
    ]);
    assert.equal(pending.approvals.length, 1);
    const [gate] = pending.approvals;
    assert.equal(gate.status, 'pending');
    assert.equal(gate.activationId, pending.activations[2].id);
    assert.deepEqual(gate.evidence, { kind: 'agent_text', text: evidence, turnId: pending.activations[1].turnId });
    assert.match(gate.evidenceHash, /^[a-f0-9]{64}$/);

    const updated = await publishWorkflow(page, workflow.id, workflow.draftVersion, graph(latestAgent.id, newEnd));
    assert.equal(updated.revisions.length, 2);
    assert.notEqual(updated.revisions[1].id, firstRevision.id);
    await closeApp(app);
    app = undefined;
    const reopened = await launch();
    await openScreen(reopened, 'Запросы');
    const card = await verifyApproval(reopened);
    assert.deepEqual(await onlyRun(reopened, firstRevision, projectId), pending);
    await card.getByRole('button', { name: 'Одобрить', exact: true }).click();
    await reopened.getByText('Нет ожидающих решений.', { exact: true }).waitFor();
    await openScreen(reopened, 'Запуски');
    const detail = reopened.getByRole('region', { name: 'Ход выполнения' });
    await detail.getByText(oldEnd, { exact: true }).waitFor();
    await runStatus(detail, 'Завершено').waitFor();
    assert.equal(await detail.getByText(newEnd, { exact: true }).count(), 0);
    assert.equal(await detail.getByText(rejectEnd, { exact: true }).count(), 0);
    const completed = await onlyRun(reopened, firstRevision, projectId);
    assert.equal(completed.id, pending.id);
    assert.equal(completed.status, 'succeeded');
    assert.deepEqual(completed.activations.map(step => [step.nodeId, step.status]), [
      ['start', 'succeeded'], ['agent', 'succeeded'], ['approval', 'succeeded'], ['approved', 'succeeded'],
    ]);
    assert.equal(completed.activations[1].id, pending.activations[1].id);
    assert.equal(completed.approvals.length, 1);
    assert.equal(completed.approvals[0].id, gate.id);
    assert.equal(completed.approvals[0].status, 'approved');
    assert.equal(completed.approvals[0].evidenceHash, gate.evidenceHash);
    const discussion = await postDiscussion(reopened, completedNote);
    const historyList = discussion.getByRole('list', { name: 'Сообщения обсуждения', exact: true });
    assert.deepEqual(await historyList.locator('li p').allTextContents(), [pendingNote, completedNote]);
    await detail.getByRole('button', { name: 'Открыть чат шага', exact: true }).click();
    const history = reopened.getByRole('list', { name: 'История чата' });
    await history.locator('.turn[data-status=succeeded] .message-agent').getByText(evidence, { exact: true }).waitFor();
    const stored = await request(reopened, { type: 'snapshot', conversationId: completed.activations[1].conversationId });
    const chat = stored.conversations.find(item => item.id === completed.activations[1].conversationId);
    const originalAgent = workflow.draft.nodes.find(node => node.kind === 'agent').agentRevisionId;
    assert.equal(chat.agentRevisionId, originalAgent);
    assert.equal(stored.turns.length, 1);
    assert.equal(stored.turns[0].id, gate.evidence.turnId);
    assert.equal(fixture.count, 1);
    await cancelActiveRun(reopened, fixture, updated.revisions[1], completed);
    await reworkCompletedRun(app, reopened, fixture, completed, join(root, 'rework.json'));
    console.log('Electron verified pause, pinned revisions, persisted discussion and approval, cancellation, and rework with a fresh approval.');
  } finally {
    try { await closeApp(app); }
    finally {
      await fixture?.close();
      if (dirname(root) === base && basename(root).startsWith('pi-pa-desktop-workflow-run-')) {
        await rm(root, { force: true, recursive: true, maxRetries: 3 });
      }
    }
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
