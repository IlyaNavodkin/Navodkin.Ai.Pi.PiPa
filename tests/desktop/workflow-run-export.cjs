const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { dirname, join, resolve } = require('node:path');
const { _electron } = require('playwright-core');
const { createPiFixture } = require('../../spikes/pi/r04.cjs');

const repo = resolve(__dirname, '../..');
const output = 'Экспортируемый ответ Pi. '.repeat(350);
const report = Buffer.from('Результат из проекта.\n');

function request(page, command) {
  return page.evaluate(input => window.piPa.request(input), command);
}

async function seed(page, projectId) {
  const savedAgent = await request(page, {
    type: 'agent.save', id: randomUUID(), expectedVersion: 0,
    settings: { name: 'Проверка экспорта', description: '', model: 'default', thinking: 'default',
      avatar: 'initials', avatarTone: 'fern', instructions: '', piTools: [], mcpTools: [] },
  });
  const agent = await request(page, { type: 'agent.publish', id: savedAgent.id, expectedVersion: savedAgent.draftVersion });
  const graph = {
    name: 'Экспорт запуска',
    nodes: [
      { id: 'start', kind: 'start', label: 'Начало', detail: '', position: { x: 0, y: 120 } },
      { id: 'agent', kind: 'agent', label: 'Ответ', detail: 'Ответь на запрос экспорта.',
        agentRevisionId: agent.revisions[0].id, resultFormat: 'text', position: { x: 180, y: 120 } },
      { id: 'approval', kind: 'approval', label: 'Решение', detail: 'Подтвердить ответ?', position: { x: 320, y: 120 } },
      { id: 'approved', kind: 'end', label: 'Принято', detail: '', position: { x: 500, y: 0 } },
      { id: 'rejected', kind: 'end', label: 'Отклонено', detail: '', position: { x: 500, y: 220 } },
    ],
    edges: [
      { id: 'begin', source: 'start', target: 'agent', branch: 'next' },
      { id: 'ask', source: 'agent', target: 'approval', branch: 'next' },
      { id: 'accept', source: 'approval', target: 'approved', branch: 'approve' },
      { id: 'reject', source: 'approval', target: 'rejected', branch: 'reject' },
    ],
  };
  const saved = await request(page, { type: 'workflow.save', id: randomUUID(), expectedVersion: 0, graph });
  const published = await request(page, { type: 'workflow.publish', id: saved.id, expectedVersion: saved.draftVersion });
  const revision = published.revisions[0];
  const run = await request(page, {
    type: 'workflow.run.start', projectId, revisionId: revision.id, requestId: randomUUID(), input: 'Вход для экспорта',
  });
  return { run, revision };
}

async function chooseDestination(app, filePath, canceled = false) {
  await app.evaluate(({ dialog }, result) => {
    dialog.showSaveDialog = async (_window, options) => {
      globalThis.pipaLastSaveOptions = options;
      return result;
    };
  }, { canceled, filePath });
}

async function main() {
  const temporary = await realpath(tmpdir());
  const root = await mkdtemp(join(temporary, 'pipa-export-test-'));
  const project = join(root, 'project');
  const exportDir = join(root, 'exports');
  const exported = join(exportDir, 'run.json');
  const existing = join(exportDir, 'existing.json');
  const raced = join(exportDir, 'race.json');
  const canceled = join(exportDir, 'canceled.json');
  let fixture;
  let app;
  try {
    await Promise.all([mkdir(project), mkdir(exportDir)]);
    await writeFile(join(project, 'report.txt'), report);
    await writeFile(existing, 'preserve existing file\n');
    fixture = await createPiFixture(root);
    app = await _electron.launch({
      executablePath: require('electron'), args: [repo], cwd: repo,
      env: { ...fixture.environment, PIPA_PROFILE_DIR: join(root, 'profile') }, timeout: 20_000,
    });
    const page = await require('./workflow-window.cjs')(app);
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on('pageerror', failure => errors.push(failure.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, project);
    await page.getByRole('button', { name: 'Открыть папку' }).click();
    await page.getByRole('button', { name: 'Новый чат', exact: true }).waitFor();
    const { projects } = await request(page, { type: 'snapshot' });
    const { run, revision } = await seed(page, projects[0].id);
    (await fixture.waitFor(1)).reply(output);

    await page.getByRole('navigation', { name: 'Разделы приложения' }).getByRole('button', { name: 'Запуски', exact: true }).click();
    const detail = page.getByRole('region', { name: 'Ход выполнения' });
    await detail.getByText('Ждёт решения', { exact: true }).first().waitFor();
    const pending = await request(page, { type: 'workflow.run.get', runId: run.id });
    const gate = pending.approvals[0];
    await request(page, {
      type: 'workflow.approval.decide', approvalId: gate.id, expectedVersion: gate.version, evidenceHash: gate.evidenceHash,
      requestId: randomUUID(), decision: 'approve',
    });
    await detail.getByText('Принято', { exact: true }).waitFor();
    await detail.getByText('Артефакты запуска', { exact: true }).click();
    await require('./choose-field.cjs')(detail.getByRole('combobox', { name: 'Шаг для артефакта' }), { label: 'Ответ' });
    await detail.getByRole('textbox', { name: 'Путь к файлу проекта' }).fill('report.txt');
    await detail.getByRole('button', { name: 'Сохранить артефакт', exact: true }).click();
    const preview = page.getByRole('dialog').filter({ has: page.getByRole('button', { name: 'Подтвердить сохранение' }) });
    await preview.getByText(report.toString().trim(), { exact: true }).waitFor();
    await preview.getByRole('button', { name: 'Подтвердить сохранение' }).click();
    await detail.getByText('Артефакт сохранён.', { exact: true }).waitFor();
    const button = detail.getByRole('button', { name: 'Экспортировать JSON', exact: true });

    await chooseDestination(app, exported);
    const scope = { projectId: run.projectId, runId: run.id };
    const invalid = await page.evaluate(input => window.piPa.exportWorkflowRun(input), { ...scope, filePath: canceled });
    assert.deepEqual(invalid, { status: 'error', reason: 'invalid_snapshot' });
    const otherProject = await page.evaluate(input => window.piPa.exportWorkflowRun(input), { ...scope, projectId: randomUUID() });
    assert.deepEqual(otherProject, { status: 'error', reason: 'invalid_snapshot' });
    assert.equal(await app.evaluate(() => Boolean(globalThis.pipaLastSaveOptions)), false);
    await button.click();
    await detail.getByText('Снимок сохранён в файл run.json.', { exact: true }).waitFor();
    const options = await app.evaluate(() => globalThis.pipaLastSaveOptions);
    assert.equal(options.defaultPath, 'pi-pa-run-' + run.id + '.json');
    assert.deepEqual(options.filters, [{ name: 'JSON', extensions: ['json'] }]);
    const saved = JSON.parse(await readFile(exported, 'utf8'));
    assert.equal(saved.format, 'pi-pa.workflow-run');
    assert.equal(saved.version, 1);
    assert.equal(saved.run.id, run.id);
    assert.equal(saved.run.status, 'succeeded');
    assert.deepEqual(saved.run.revision, { id: revision.id, name: revision.name, number: revision.number });
    assert.deepEqual(saved.run.input, { text: 'Вход для экспорта', truncated: false });
    assert.deepEqual(saved.activations.map(step => step.nodeId), ['start', 'agent', 'approval', 'approved']);
    assert.deepEqual(saved.activations[1].output, { text: output.slice(0, 4096), truncated: true });
    assert.equal(saved.approvals.length, 1);
    assert.equal(saved.approvals[0].status, 'approved');
    assert.equal(saved.approvals[0].evidenceHash, gate.evidenceHash);
    assert.equal(saved.approvals[0].evidence.truncated, true);
    assert.equal(saved.artifacts.length, 1);
    assert.deepEqual(saved.artifacts[0].segments, ['report.txt']);
    assert.deepEqual(saved.artifacts[0].scope, { runId: run.id, activationId: saved.activations[1].id, turnId: saved.activations[1].turnId });
    assert.equal(saved.artifacts[0].sha256, createHash('sha256').update(report).digest('hex'));
    assert.equal(saved.artifacts[0].sizeBytes, report.length);
    assert.equal(saved.artifacts[0].mime, 'text/plain');
    assert.doesNotMatch(JSON.stringify(saved.artifacts[0]), /Результат из проекта/);

    await chooseDestination(app, existing);
    await button.click();
    await detail.getByRole('alert').getByText('Файл уже существует. Выберите другое имя.', { exact: true }).waitFor();
    assert.equal(await readFile(existing, 'utf8'), 'preserve existing file\n');

    await chooseDestination(app, raced);
    await app.evaluate((_, target) => {
      const fs = process.getBuiltinModule('node:fs/promises');
      const link = fs.link;
      fs.link = async (staged, destination) => {
        if (destination === target) {
          fs.link = link;
          await fs.writeFile(target, 'created concurrently\n', { flag: 'wx' });
        }
        return link(staged, destination);
      };
    }, raced);
    await button.click();
    await detail.getByRole('alert').getByText('Файл уже существует. Выберите другое имя.', { exact: true }).waitFor();
    assert.equal(await readFile(raced, 'utf8'), 'created concurrently\n');

    await chooseDestination(app, canceled, true);
    await button.click();
    await detail.getByText('Экспорт отменён.', { exact: true }).waitFor();
    assert.deepEqual((await readdir(exportDir)).sort(), ['existing.json', 'race.json', 'run.json']);
    assert.deepEqual(errors, []);
    console.log('Workflow run JSON export passed in Electron with pinned revision, bounded output, approvals, cancellation and no overwrite.');
  } finally {
    try { await app?.close(); }
    finally {
      await fixture?.close();
      const target = await realpath(root);
      assert.equal(dirname(target), temporary);
      await rm(target, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

main().catch(failure => {
  console.error(failure);
  process.exitCode = 1;
});
