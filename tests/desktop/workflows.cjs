const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdir, mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { _electron: electron } = require('playwright-core');
const { createPiFixture } = require('../../spikes/pi/r04.cjs');

const repo = resolve(__dirname, '../..');
const historyPrompt = 'PIPA_WORKFLOW_REAL_CHAT';
const historyReply = 'PIPA_WORKFLOW_REAL_ANSWER';
const v1Name = 'Рабочая схема первая';
const v2Name = 'Рабочая схема вторая';
const v2Node = 'Проверенный финиш';
const agentName = 'Проверка изоляции каталога';

function nav(page, name) {
  return page.getByRole('navigation', { name: 'Разделы приложения' }).getByRole('button', { name, exact: true });
}

function nameField(page) {
  return page.getByRole('textbox', { name: 'Название схемы', exact: true });
}

function request(page, command) {
  return page.evaluate(input => window.piPa.request(input), command);
}

async function onlyWorkflow(page) {
  const { workflows } = await request(page, { type: 'workflow.list' });
  assert.equal(workflows.length, 1);
  return workflows[0];
}

async function checkHistory(page) {
  await page.getByRole('button', { name: historyPrompt, exact: true }).click();
  const list = page.getByRole('list', { name: 'История чата' });
  const row = list.locator('.turn[data-status=succeeded]');
  await row.getByText(historyPrompt, { exact: true }).waitFor();
  await row.getByText(historyReply, { exact: true }).waitFor();
  assert.equal(await list.locator('.turn').count(), 1);
}

async function publish(page, number) {
  await page.getByRole('button', { name: 'Опубликовать', exact: true }).click();
  await page.getByText(`Опубликована ревизия v${number}.`, { exact: true }).waitFor();
}

function nodeLabel(page, label) {
  return page.getByText(label, { exact: true }).and(page.locator('.react-flow__node .wf-step-caption strong'));
}

async function openRevision(page, number, name, endLabel) {
  await page.getByRole('button', { name: `Открыть ревизию v${number}`, exact: true }).click();
  await page.getByRole('heading', { name, exact: true }).waitFor();
  await page.getByText('Опубликованная ревизия', { exact: true }).waitFor();
  assert.equal(await nameField(page).inputValue(), name);
  assert.equal(await nameField(page).evaluate(input => input.readOnly), true);
  assert.equal(await page.getByRole('button', { name: 'Сохранить черновик', exact: true }).count(), 0);
  await nodeLabel(page, endLabel).click();
  const nodeName = page.getByRole('textbox', { name: 'Название узла', exact: true });
  assert.equal(await nodeName.inputValue(), endLabel);
  assert.equal(await nodeName.isDisabled(), true);
  await page.getByRole('button', { name: 'Вернуться к черновику', exact: true }).click();
  await page.getByRole('heading', { name: v2Name, exact: true }).waitFor();
  assert.equal(await nameField(page).evaluate(input => input.readOnly), false);
}

async function createRevisions(page) {
  await nav(page, 'Схемы').click();
  await page.getByRole('heading', { name: 'Создайте схему', exact: true }).waitFor();
  await page.getByRole('button', { name: /Новая схема/ }).click();
  await page.getByRole('heading', { name: 'Схема 1', exact: true }).waitFor();
  await nameField(page).fill(v1Name);
  await page.getByRole('button', { name: 'Добавить узел Условие', exact: true }).click();
  await page.getByRole('button', { name: 'Проверить', exact: true }).click();
  await page.getByRole('alert').getByText('Узел «Условие» недостижим от старта.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Удалить узел', exact: true }).click();
  await page.getByRole('button', { name: 'Сохранить черновик', exact: true }).click();
  await page.getByText('Черновик сохранён.', { exact: true }).waitFor();
  const saved = await onlyWorkflow(page);
  assert.equal(saved.draft.name, v1Name);
  assert.deepEqual(saved.revisions, []);

  await publish(page, 1);
  const first = await onlyWorkflow(page);
  assert.equal(first.id, saved.id);
  const [v1] = first.revisions;
  assert.equal(v1.number, 1);
  assert.equal(v1.name, v1Name);
  assert.equal(v1.draftVersion, saved.draftVersion);
  const firstRevision = await request(page, { type: 'workflow.revision.get', revisionId: v1.id });
  assert.deepEqual(firstRevision.graph, saved.draft);

  await nameField(page).fill(v2Name);
  await nodeLabel(page, 'Финиш').click();
  await page.getByRole('textbox', { name: 'Название узла', exact: true }).fill(v2Node);
  await publish(page, 2);
  const second = await onlyWorkflow(page);
  assert.equal(second.id, first.id);
  assert.equal(second.draftVersion, first.draftVersion + 1);
  assert.equal(second.revisions.length, 2);
  assert.deepEqual(second.revisions[0], v1);
  const v2 = second.revisions[1];
  assert.notEqual(v1.id, v2.id);
  assert.equal(v2.number, 2);
  assert.equal(v2.name, v2Name);
  assert.equal(v2.draftVersion, second.draftVersion);
  assert.equal(second.draft.nodes.find(node => node.kind === 'end')?.label, v2Node);
  assert.deepEqual(second.draft.edges, firstRevision.graph.edges);

  await page.getByRole('button', { name: new RegExp(v2Name) }).click();
  await page.locator('.react-flow__pane').click({ position: { x: 16, y: 16 } });
  await openRevision(page, 1, v1Name, 'Финиш');
  await openRevision(page, 2, v2Name, v2Node);
  assert.deepEqual(await request(page, { type: 'workflow.revision.get', revisionId: v1.id }), firstRevision);
  return { workflow: second, firstRevision };
}

async function verifyCatalogIsolation(page, fixture, workflow, originalHistory) {
  const originalAgents = await request(page, { type: 'agent.list' });
  assert.deepEqual(originalAgents.agents, []);
  await nav(page, 'Агенты').click();
  assert.equal(await page.getByRole('button', { name: 'Демо-каталог', exact: true }).count(), 0);
  await page.getByRole('button', { name: 'Создать агента' }).click();
  await page.getByRole('textbox', { name: 'Имя агента' }).fill(agentName);
  await page.getByRole('textbox', { name: 'Системные инструкции' }).fill('Проверка изоляции каталога.');
  await page.getByRole('button', { name: 'Сохранить черновик', exact: true }).click();
  await page.getByText('Черновик сохранён.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Опубликовать ревизию', exact: true }).click();
  await page.getByText('Ревизия v1 опубликована.', { exact: true }).waitFor();

  const published = await request(page, { type: 'agent.list' });
  assert.deepEqual(published.agents.map(agent => agent.revisions.map(r => r.name)), [[agentName]]);
  await nav(page, 'Схемы').click();
  await page.getByRole('heading', { name: v2Name, exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Демо-схемы', exact: true }).count(), 0);
  await openRevision(page, 1, v1Name, 'Финиш');
  assert.deepEqual(await onlyWorkflow(page), workflow);
  assert.deepEqual(await request(page, { type: 'agent.list' }), published);
  assert.deepEqual(await request(page, { type: 'snapshot' }), originalHistory);
  assert.equal(fixture.count, 1, 'Publishing an agent or workflow must not start a Pi turn.');
  assert.equal(await page.getByText('Макет', { exact: true }).count(), 0);
  await checkHistory(page);
}

function checkDatabase(profile, { workflow, firstRevision }) {
  const db = new DatabaseSync(join(profile, 'state.sqlite'), { readOnly: true });
  try {
    const definitions = db.prepare('SELECT id, draft_version, draft_graph FROM workflow_definitions').all();
    assert.deepEqual(definitions.map(draft => [draft.id, draft.draft_version, JSON.parse(draft.draft_graph)]),
      [[workflow.id, workflow.draftVersion, workflow.draft]]);
    const revisions = db.prepare('SELECT id, workflow_id, number, graph FROM workflow_revisions ORDER BY number').all();
    assert.deepEqual(revisions.map(entry => [entry.id, entry.workflow_id, entry.number, JSON.parse(entry.graph)]), [
      [workflow.revisions[0].id, workflow.id, 1, firstRevision.graph],
      [workflow.revisions[1].id, workflow.id, 2, workflow.draft],
    ]);
  } finally {
    db.close();
  }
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
  const root = await mkdtemp(join(base, 'pi-pa-desktop-workflows-'));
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
    await page.getByRole('button', { name: 'Новый чат', exact: true }).click();
    await page.getByRole('textbox', { name: 'Сообщение для Pi' }).fill(historyPrompt);
    await page.getByRole('button', { name: 'Отправить', exact: true }).click();
    const call = await fixture.waitFor(1);
    assert.deepEqual(call.users, [historyPrompt]);
    call.reply(historyReply);
    await checkHistory(page);
    const originalHistory = await request(page, { type: 'snapshot' });

    const updated = await createRevisions(page);
    await verifyCatalogIsolation(page, fixture, updated.workflow, originalHistory);
    await closeApp(app);
    app = undefined;
    checkDatabase(profile, updated);

    const reopened = await launch();
    await nav(reopened, 'Схемы').click();
    await reopened.getByRole('heading', { name: v2Name, exact: true }).waitFor();
    assert.deepEqual(await onlyWorkflow(reopened), updated.workflow);
    await openRevision(reopened, 1, v1Name, 'Финиш');
    assert.deepEqual(await request(reopened, { type: 'workflow.revision.get', revisionId: updated.firstRevision.id }), updated.firstRevision);
    await checkHistory(reopened);
    assert.deepEqual(await request(reopened, { type: 'snapshot' }), originalHistory);
    assert.equal(fixture.count, 1);
    console.log('Electron verified production workflow validation, immutable revisions, SQLite persistence, catalog isolation and chat history across restart.');
  } finally {
    try { await closeApp(app); }
    finally {
      await fixture?.close();
      if (dirname(root) === base && basename(root).startsWith('pi-pa-desktop-workflows-')) {
        await rm(root, { force: true, recursive: true, maxRetries: 3 });
      }
    }
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
