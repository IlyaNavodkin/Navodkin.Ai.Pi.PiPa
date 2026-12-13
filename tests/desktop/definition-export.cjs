const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const { _electron: electron } = require('playwright-core');
const { createPiFixture } = require('../../spikes/pi/r04.cjs');

const repo = resolve(__dirname, '../..');
const initialAgentName = 'Агент первой ревизии';
const laterAgentName = 'Агент второй ревизии';
const initialInstructions = 'Инструкции опубликованной первой версии.';
const laterInstructions = 'Инструкции опубликованной второй версии.';
const initialWorkflowName = 'Первая ревизия маршрута';
const laterWorkflowName = 'Вторая ревизия маршрута';

function request(page, command) {
  return page.evaluate(input => window.piPa.request(input), command);
}

async function openScreen(page, name) {
  const nav = page.getByRole('navigation', { name: 'Разделы приложения' });
  await nav.getByRole('button', { name, exact: true }).click();
}

async function pickFile(app, kind, revisionId, path, canceled = false) {
  await app.evaluate(({ dialog }, expected) => {
    dialog.showSaveDialog = async (window, options) => {
      if (!window || options.title !== expected.title || options.defaultPath !== expected.defaultPath ||
          options.filters.length !== 1 || options.filters[0].extensions.join(',') !== 'json') {
        throw new Error('Unexpected definition export dialog.');
      }
      return { canceled: expected.canceled, filePath: expected.path };
    };
  }, {
    title: kind === 'agent' ? 'Сохранить ревизию агента' : 'Сохранить ревизию схемы',
    defaultPath: `pi-pa-${kind}-${revisionId}.json`, path, canceled,
  });
}

async function publishAgent(page, name, instructions, number) {
  await page.getByRole('textbox', { name: 'Имя агента', exact: true }).fill(name);
  await page.getByRole('textbox', { name: 'Системные инструкции', exact: true }).fill(instructions);
  await page.getByRole('button', { name: 'Сохранить черновик', exact: true }).click();
  await page.getByText('Черновик сохранён.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Опубликовать ревизию', exact: true }).click();
  await page.getByText(`Ревизия v${number} опубликована.`, { exact: true }).waitFor();
}

async function exportAgent(app, page, directory) {
  await openScreen(page, 'Агенты');
  await page.getByRole('button', { name: 'Создать агента', exact: true }).click();
  await publishAgent(page, initialAgentName, initialInstructions, 1);
  await publishAgent(page, laterAgentName, laterInstructions, 2);
  const { agents } = await request(page, { type: 'agent.list' });
  assert.equal(agents.length, 1);
  const [agent] = agents;
  assert.equal(agent.revisions.length, 2);
  const [first, second] = agent.revisions;
  assert.equal(first.settings.instructions, initialInstructions);
  assert.equal(second.settings.instructions, laterInstructions);
  const card = page.locator('.agent-revisions details').filter({ has: page.getByText('v1', { exact: true }) });
  await card.locator('summary').click();
  await card.getByText(initialInstructions, { exact: true }).waitFor();
  const exportButton = card.getByRole('button', { name: 'Экспортировать JSON', exact: true });

  await pickFile(app, 'agent', first.id, join(directory, 'cancelled.json'), true);
  await exportButton.click();
  await card.getByRole('status').and(card.getByText('Экспорт отменён.', { exact: true })).waitFor();
  assert.deepEqual(await readdir(directory), []);
  const existing = join(directory, 'existing.json');
  const marker = 'PREEXISTING_FILE_BYTES\n';
  await writeFile(existing, marker, { flag: 'wx' });
  await pickFile(app, 'agent', first.id, existing);
  await exportButton.click();
  await card.getByRole('alert').and(card.getByText('Файл уже существует. Выберите другое имя.', { exact: true })).waitFor();
  assert.equal(await readFile(existing, 'utf8'), marker);

  const output = join(directory, 'agent-v1.json');
  await pickFile(app, 'agent', first.id, output);
  await exportButton.click();
  await card.getByRole('status').filter({ hasText: 'Ревизия сохранена в файл agent-v1.json.' }).waitFor();
  assert.deepEqual(JSON.parse(await readFile(output, 'utf8')), {
    format: 'pi-pa.agent-definition', version: 1, agentId: agent.id, revision: first,
  });

  const rejected = await page.evaluate(revisionId => window.piPa.exportDefinition({
    kind: 'agent', revisionId, settings: { instructions: 'UNTRUSTED_RENDERER_PAYLOAD' },
  }), first.id);
  assert.deepEqual(rejected, { status: 'error', reason: 'invalid_snapshot' });
  await page.getByRole('button', { name: 'Демо-каталог', exact: true }).click();
  await page.locator('.agent-revisions summary').first().click();
  assert.equal(await page.getByRole('button', { name: 'Экспортировать JSON', exact: true }).count(), 0);
  return first.id;
}

async function exportWorkflow(app, page, directory, agentRevisionId) {
  const id = randomUUID();
  const graph = {
    name: initialWorkflowName,
    nodes: [
      { id: 'start', kind: 'start', label: 'Начало', position: { x: 0, y: 120 }, detail: '' },
      {
        id: 'agent', kind: 'agent', label: 'Ревизия агента', position: { x: 220, y: 120 }, detail: 'Рабочая задача',
        agentRevisionId, resultFormat: 'text', maxVisits: 2,
      },
      {
        id: 'condition', kind: 'condition', label: 'Условие', position: { x: 440, y: 120 }, detail: '',
        predicate: { source: { type: 'agent_output', nodeId: 'agent' }, operator: 'contains', value: 'Связанный результат' },
      },
      {
        id: 'check', kind: 'check', label: 'Проверка', position: { x: 540, y: 20 }, detail: '',
        executableCheck: { executable: 'C:\\tools\\verify.exe', args: ['--fixture', 'Точный аргумент'], timeoutMs: 1800 },
      },
      { id: 'yes', kind: 'end', label: 'Финиш Да', position: { x: 660, y: 50 }, detail: '' },
      { id: 'no', kind: 'end', label: 'Финиш Нет', position: { x: 660, y: 200 }, detail: '' },
    ],
    edges: [
      { id: 'begin', source: 'start', target: 'agent', branch: 'next' },
      { id: 'evaluate', source: 'agent', target: 'condition', branch: 'next' },
      { id: 'accept', source: 'condition', target: 'check', branch: 'yes' },
      { id: 'decline', source: 'condition', target: 'no', branch: 'no' },
      { id: 'verified', source: 'check', target: 'yes', branch: 'pass' },
      { id: 'failed', source: 'check', target: 'no', branch: 'fail' },
      { id: 'blocked', source: 'check', target: 'no', branch: 'block' },
    ],
  };
  await request(page, { type: 'workflow.save', id, expectedVersion: 0, graph });
  await openScreen(page, 'Схемы');
  await page.getByRole('heading', { name: initialWorkflowName, exact: true }).waitFor();
  const publish = page.getByRole('button', { name: 'Опубликовать', exact: true });
  await publish.click();
  await page.getByText('Опубликована ревизия v1.', { exact: true }).waitFor();
  await page.getByRole('textbox', { name: 'Название схемы', exact: true }).fill(laterWorkflowName);
  await publish.click();
  await page.getByText('Опубликована ревизия v2.', { exact: true }).waitFor();
  const { workflows } = await request(page, { type: 'workflow.list' });
  assert.equal(workflows.length, 1);
  assert.equal(workflows[0].revisions.length, 2);
  const [first, second] = workflows[0].revisions;
  assert.equal(first.name, initialWorkflowName);
  assert.equal(second.name, laterWorkflowName);
  const saved = await request(page, { type: 'workflow.revision.get', revisionId: first.id });
  const { workflowId, ...revision } = saved;
  assert.deepEqual(revision.graph, graph);

  assert.equal(await page.getByRole('button', { name: 'Экспортировать JSON', exact: true }).count(), 0);
  await page.getByRole('button', { name: 'Открыть ревизию v1', exact: true }).click();
  await page.getByRole('heading', { name: initialWorkflowName, exact: true }).waitFor();
  const output = join(directory, 'workflow-v1.json');
  await pickFile(app, 'workflow', first.id, output);
  await page.getByRole('button', { name: 'Экспортировать JSON', exact: true }).click();
  await page.getByRole('status').filter({ hasText: 'Ревизия сохранена в файл workflow-v1.json.' }).waitFor();
  assert.deepEqual(JSON.parse(await readFile(output, 'utf8')), {
    format: 'pi-pa.workflow-definition', version: 1, workflowId, revision,
  });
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
  const root = await mkdtemp(join(base, 'pi-pa-desktop-definitions-'));
  const output = join(root, 'export');
  let app;
  let fixture;
  try {
    await mkdir(output);
    fixture = await createPiFixture(root);
    app = await electron.launch({
      executablePath: require('electron'), args: [repo], cwd: repo,
      env: { ...fixture.environment, PIPA_PROFILE_DIR: join(root, 'profile') }, timeout: 20_000,
    });
    const page = await require('./russian-window.cjs')(app);
    page.setDefaultTimeout(12_000);
    const agentRevisionId = await exportAgent(app, page, output);
    await exportWorkflow(app, page, output, agentRevisionId);
    assert.deepEqual((await readdir(output)).sort(), ['agent-v1.json', 'existing.json', 'workflow-v1.json']);
    assert.equal(fixture.count, 0, 'Exporting definitions must not call a model.');
    console.log('Electron verified native JSON export of exact published agent and workflow revisions, cancellation, and no overwrite.');
  } finally {
    try { await closeApp(app); }
    finally {
      await fixture?.close();
      const target = await realpath(root);
      if (dirname(target) === base && basename(target).startsWith('pi-pa-desktop-definitions-')) {
        await rm(target, { force: true, recursive: true, maxRetries: 3 });
      }
    }
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
