const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { mkdir, mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const { _electron: electron } = require('playwright-core');
const { createPiFixture } = require('../../spikes/pi/r04.cjs');

const repo = resolve(__dirname, '../..');
const name = 'Маршрутизация результата';
const agentName = 'Агент проверяемого текста';
const agentLabel = 'Локальный результат';
const checkLabel = 'Проверить ответ агента';
const conditionLabel = 'Сверить вход запуска';
const task = 'PIPA_PREDICATE_AGENT_TASK';
const acceptedInput = 'PIPA_PREDICATE_INPUT_EXACT';
const otherInput = 'PIPA_PREDICATE_INPUT_EXACT_SUFFIX';
const match = 'PIPA_PREDICATE_MATCH';
const miss = 'PIPA_PREDICATE_UNMATCHED';
const response = `Начало ${match} конец.`;
const terminals = {
  yes_end: 'Завершение по ветке Да',
  no_end: 'Завершение по ветке Нет',
  fail_end: 'Завершение по ветке Ошибка',
  block_end: 'Завершение по ветке Блокировка',
};

function request(page, command) {
  return page.evaluate(input => window.piPa.request(input), command);
}

async function openScreen(page, name) {
  const nav = page.getByRole('navigation', { name: 'Разделы приложения' });
  await nav.getByRole('button', { name, exact: true }).click();
}

function graph(agentRevisionId) {
  function node(id, kind, label, x, y, detail = '') {
    return { id, kind, label, position: { x, y }, detail };
  }
  return {
    name,
    nodes: [
      node('start', 'start', 'Старт маршрута', 0, 120),
      { ...node('agent', 'agent', agentLabel, 190, 120, task), agentRevisionId, resultFormat: 'text' },
      node('check', 'check', checkLabel, 380, 120),
      node('condition', 'condition', conditionLabel, 570, 120),
      node('yes_end', 'end', terminals.yes_end, 760, 35),
      node('no_end', 'end', terminals.no_end, 760, 210),
      node('fail_end', 'end', terminals.fail_end, 570, -20),
      node('block_end', 'end', terminals.block_end, 570, 260),
    ],
    edges: [
      { id: 'to_agent', source: 'start', target: 'agent', branch: 'next' },
      { id: 'to_check', source: 'agent', target: 'check', branch: 'next' },
      { id: 'pass', source: 'check', target: 'condition', branch: 'pass' },
      { id: 'fail', source: 'check', target: 'fail_end', branch: 'fail' },
      { id: 'block', source: 'check', target: 'block_end', branch: 'block' },
      { id: 'yes', source: 'condition', target: 'yes_end', branch: 'yes' },
      { id: 'no', source: 'condition', target: 'no_end', branch: 'no' },
    ],
  };
}

async function seed(page) {
  await openScreen(page, 'Агенты');
  await page.getByRole('button', { name: 'Создать агента', exact: true }).click();
  assert.equal(await page.getByRole('checkbox', { name: 'Просмотр общей вкладки', exact: true }).isChecked(), true);
  await page.getByRole('textbox', { name: 'Имя агента', exact: true }).fill(agentName);
  await page.getByRole('button', { name: 'Сохранить черновик', exact: true }).click();
  await page.getByText('Черновик сохранён.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Опубликовать ревизию', exact: true }).click();
  await page.getByText('Ревизия v1 опубликована.', { exact: true }).waitFor();
  const { agents } = await request(page, { type: 'agent.list' });
  const published = agents.find(agent => agent.name === agentName);
  assert.equal(published.revisions.length, 1);
  const id = randomUUID();
  await request(page, { type: 'workflow.save', id, expectedVersion: 0, graph: graph(published.revisions[0].id) });
  return id;
}

async function selectNode(page, label) {
  const node = page.getByText(label, { exact: true }).and(page.locator('.react-flow__node .wf-step-caption strong'));
  await node.click();
  const pane = page.getByRole('complementary', { name: 'Инспектор схемы', exact: true });
  await pane.getByRole('heading', { name: 'Параметры узла', exact: true }).waitFor();
  return {
    source: pane.getByRole('combobox', { name: 'Источник данных', exact: true }),
    operator: pane.getByRole('combobox', { name: 'Операция сравнения', exact: true }),
    value: pane.getByRole('textbox', { name: 'Ожидаемое значение', exact: true }),
  };
}

async function publish(page, id, number) {
  await page.getByRole('button', { name: 'Опубликовать', exact: true }).click();
  const success = `Опубликована ревизия v${number}.`;
  const notice = page.getByText(success, { exact: true }).or(page.locator('.wf-notice[role="alert"]'));
  await notice.waitFor();
  assert.equal(await notice.textContent(), success);
  const { workflows } = await request(page, { type: 'workflow.list' });
  const entry = workflows.find(workflow => workflow.id === id);
  assert.equal(entry.revisions.length, number);
  return request(page, { type: 'workflow.revision.get', revisionId: entry.revisions[number - 1].id });
}

async function publishPredicates(page, id) {
  await openScreen(page, 'Схемы');
  await page.getByRole('heading', { name, exact: true }).waitFor();
  const check = await selectNode(page, checkLabel);
  await require('./choose-field.cjs')(check.source, { label: `Ответ агента «${agentLabel}»` });
  await require('./choose-field.cjs')(check.operator, { label: 'Содержит' });
  await check.value.fill(match);

  const condition = await selectNode(page, conditionLabel);
  await require('./choose-field.cjs')(condition.source, { label: 'Входные данные запуска' });
  await require('./choose-field.cjs')(condition.operator, { label: 'Совпадает целиком' });
  await condition.value.fill(acceptedInput);
  const first = await publish(page, id, 1);
  const predicate = { source: { type: 'agent_output', nodeId: 'agent' }, operator: 'contains', value: match };
  assert.deepEqual(first.graph.nodes.find(node => node.id === 'check').predicate, predicate);
  assert.deepEqual(first.graph.nodes.find(node => node.id === 'condition').predicate,
    { source: { type: 'run_input' }, operator: 'equals', value: acceptedInput });

  const edited = await selectNode(page, checkLabel);
  await edited.value.fill(miss);
  const second = await publish(page, id, 2);
  assert.notEqual(second.id, first.id);
  assert.deepEqual(second.graph.nodes.find(node => node.id === 'check').predicate, { ...predicate, value: miss });
  assert.deepEqual(await request(page, { type: 'workflow.revision.get', revisionId: first.id }), first);

  await page.locator('.react-flow__pane').click({ position: { x: 16, y: 16 } });
  await page.getByRole('button', { name: 'Открыть ревизию v1', exact: true }).click();
  await page.getByText('Опубликованная ревизия', { exact: true }).waitFor();
  const locked = await selectNode(page, checkLabel);
  assert.equal(await locked.source.getAttribute('data-selected-value'), 'agent:agent');
  assert.equal(await locked.operator.getAttribute('data-selected-value'), 'contains');
  assert.equal(await locked.value.inputValue(), match);
  for (const field of Object.values(locked)) assert.equal(await field.isDisabled(), true);
  return { first, second };
}

async function startRun(page, revision, input) {
  await openScreen(page, 'Запуски');
  await page.getByRole('button', { name: 'Новый запуск', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Новый запуск workflow' });
  await require('./choose-field.cjs')(dialog.getByRole('combobox', { name: 'Ревизия схемы', exact: true }), revision.id);
  await dialog.getByRole('textbox', { name: 'Входные данные запуска', exact: true }).fill(input);
  await dialog.getByRole('button', { name: 'Запустить схему', exact: true }).click();
}

async function runCase(page, fixture, index, projectId, { revision, input, check, condition, end }) {
  const { runs: prior } = await request(page, { type: 'workflow.run.list', projectId });
  const earlier = new Set(prior.map(run => run.id));
  await startRun(page, revision, input);
  const call = await fixture.waitFor(index);
  assert.equal(call.users.length, 1);
  assert.ok(call.users[0].includes(task));
  assert.ok(call.users[0].includes(input));
  call.reply(response);

  const detail = page.getByRole('region', { name: 'Ход выполнения', exact: true });
  const steps = detail.getByRole('list', { name: 'Шаги запуска', exact: true });
  const selectedEnd = steps.getByText(terminals[end], { exact: true });
  await selectedEnd.waitFor();
  await detail.getByRole('status').and(detail.getByText('Завершено', { exact: true })).waitFor();
  await steps.getByText(`Переход ${check === 'pass' ? 'Успех' : 'Ошибка'}`, { exact: true }).waitFor();
  if (condition) await steps.getByText(`Переход ${condition === 'yes' ? 'Да' : 'Нет'}`, { exact: true }).waitFor();
  else assert.equal(await steps.getByText(conditionLabel, { exact: true }).count(), 0);
  for (const [terminal, label] of Object.entries(terminals)) {
    if (terminal !== end) assert.equal(await steps.getByText(label, { exact: true }).count(), 0);
  }

  const { runs } = await request(page, { type: 'workflow.run.list', projectId });
  const created = runs.filter(run => !earlier.has(run.id));
  assert.equal(created.length, 1);
  const run = await request(page, { type: 'workflow.run.get', runId: created[0].id });
  assert.equal(run.revisionId, revision.id);
  assert.equal(run.input, input);
  assert.equal(run.status, 'succeeded');
  assert.deepEqual(run.approvals, []);
  const sequence = [
    ['start', undefined], ['agent', undefined], ['check', check],
    ...(condition ? [['condition', condition]] : []), [end, undefined],
  ];
  assert.deepEqual(run.activations.map(step => [step.nodeId, step.branch]), sequence);
  assert.equal(run.activations[1].text, response);
}

async function verifyLoop(page, fixture, projectId, baseRevision) {
  const id = randomUUID();
  const draft = structuredClone(baseRevision.graph);
  draft.name = 'Проверка с лимитом';
  draft.edges.find(edge => edge.id === 'fail').target = 'agent';
  draft.nodes = draft.nodes.filter(node => node.id !== 'fail_end');
  const saved = await request(page, { type: 'workflow.save', id, expectedVersion: 0, graph: draft });
  await assert.rejects(request(page, { type: 'workflow.publish', id, expectedVersion: saved.draftVersion }), /цикл без ограничения/);
  await openScreen(page, 'Схемы');
  await page.getByText(draft.name, { exact: true }).and(page.locator('.wf-library-entry strong')).click();
  await selectNode(page, agentLabel);
  await require('./choose-field.cjs')(page.getByRole('combobox', { name: 'Лимит посещений узла', exact: true }), '2');
  const revision = await publish(page, id, 1);
  assert.equal(revision.graph.nodes.find(node => node.id === 'agent').maxVisits, 2);

  const detail = page.getByRole('region', { name: 'Ход выполнения', exact: true });
  const status = label => detail.getByRole('status').and(detail.getByText(label, { exact: true }));
  const noMatch = 'Тестовый ответ без искомой фразы.';
  await startRun(page, revision, acceptedInput);
  (await fixture.waitFor(4)).reply(noMatch);
  (await fixture.waitFor(5)).reply(response);
  await detail.getByText(terminals.yes_end, { exact: true }).waitFor();
  await status('Завершено').waitFor();
  const { runs } = await request(page, { type: 'workflow.run.list', projectId });
  const first = runs.find(run => run.revisionId === revision.id);
  const completed = await request(page, { type: 'workflow.run.get', runId: first.id });
  assert.deepEqual(completed.activations.filter(step => step.nodeId === 'check').map(step => step.branch), ['fail', 'pass']);
  const visits = completed.activations.filter(step => step.nodeId === 'agent');
  assert.deepEqual(visits.map(step => [step.visitNumber ?? 1, step.text]), [[1, noMatch], [2, response]]);
  assert.notEqual(visits[0].conversationId, visits[1].conversationId);
  assert.ok(visits.every(step => step.attempts.length === 1));

  await startRun(page, revision, acceptedInput);
  (await fixture.waitFor(6)).reply(noMatch);
  (await fixture.waitFor(7)).reply(noMatch);
  await detail.getByRole('alert').and(detail.getByText(/достиг лимита посещений/)).waitFor();
  await status('Ошибка').waitFor();
  assert.equal(fixture.count, 7);
  assert.equal(await detail.getByRole('button', { name: 'Повторить шаг', exact: true }).count(), 0);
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
  const root = await mkdtemp(join(base, 'pi-pa-desktop-workflow-predicates-'));
  const profile = join(root, 'profile');
  const project = join(root, 'project');
  let fixture;
  let app;
  try {
    fixture = await createPiFixture(root);
    await mkdir(project);
    app = await electron.launch({
      executablePath: require('electron'), args: [repo], cwd: repo,
      env: { ...fixture.environment, PIPA_PROFILE_DIR: profile }, timeout: 20_000,
    });
    const page = await require('./workflow-window.cjs')(app);
    page.setDefaultTimeout(12_000);
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, project);
    await page.getByRole('button', { name: 'Открыть папку' }).click();
    await page.getByRole('button', { name: 'Новый чат', exact: true }).waitFor({ state: 'visible' });
    const { projects } = await request(page, { type: 'snapshot' });
    assert.equal(projects.length, 1);
    const id = await seed(page);
    const { first, second } = await publishPredicates(page, id);
    await runCase(page, fixture, 1, projects[0].id, { revision: first, input: acceptedInput, check: 'pass', condition: 'yes', end: 'yes_end' });
    await runCase(page, fixture, 2, projects[0].id, { revision: first, input: otherInput, check: 'pass', condition: 'no', end: 'no_end' });
    await runCase(page, fixture, 3, projects[0].id, { revision: second, input: acceptedInput, check: 'fail', end: 'fail_end' });
    await verifyLoop(page, fixture, projects[0].id, first);
    console.log('Electron verified typed predicates, bounded loop visits, pinned revisions and exact check/condition branches via local Pi.');
  } finally {
    try { await closeApp(app); }
    finally {
      await fixture?.close();
      if (dirname(root) === base && basename(root).startsWith('pi-pa-desktop-workflow-predicates-')) {
        await rm(root, { force: true, recursive: true, maxRetries: 3 });
      }
    }
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
