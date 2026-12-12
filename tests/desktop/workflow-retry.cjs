const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { mkdir, mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const { _electron: electron } = require('playwright-core');
const { createPiFixture } = require('../../spikes/pi/r04.cjs');

const repo = resolve(__dirname, '../..');
const workflowName = 'Повтор известной ошибки';
const stepLabel = 'Локальный шаг Pi';
const task = 'PIPA_RETRY_PINNED_TASK';
const input = 'PIPA_RETRY_PINNED_INPUT';
const response = 'PIPA_RETRY_SECOND_ATTEMPT';
const previousInstructions = 'PIPA_RETRY_ORIGINAL_AGENT';
const newInstructions = 'PIPA_RETRY_UPDATED_AGENT';

function request(page, command) {
  return page.evaluate(input => window.piPa.request(input), command);
}

async function openRuns(page) {
  const nav = page.getByRole('navigation', { name: 'Разделы приложения' });
  await nav.getByRole('button', { name: 'Запуски', exact: true }).click();
  const detail = page.getByRole('region', { name: 'Ход выполнения' });
  return { detail, step: detail.locator('.workflow-steps > li').filter({ has: page.getByText(stepLabel, { exact: true }) }) };
}

async function saveAgent(page, id, expectedVersion, instructions) {
  const draft = await request(page, { type: 'agent.save', id, expectedVersion, settings: {
    name: 'Агент для повторов', description: '', model: 'default', thinking: 'default', avatar: 'initials',
    avatarTone: 'fern', instructions, piTools: [], mcpTools: [],
  } });
  return request(page, { type: 'agent.publish', id, expectedVersion: draft.draftVersion });
}

async function saveWorkflow(page, id, expectedVersion, revision, detail) {
  const graph = {
    name: workflowName,
    nodes: [
      { id: 'start', kind: 'start', label: 'Начало', detail: '', position: { x: 0, y: 0 } },
      { id: 'agent', kind: 'agent', label: stepLabel, detail, agentRevisionId: revision,
        resultFormat: 'text', position: { x: 220, y: 0 } },
      { id: 'end', kind: 'end', label: 'Готово', detail: '', position: { x: 440, y: 0 } },
    ],
    edges: [
      { id: 'to_agent', source: 'start', target: 'agent', branch: 'next' },
      { id: 'to_end', source: 'agent', target: 'end', branch: 'next' },
    ],
  };
  const draft = await request(page, { type: 'workflow.save', id, expectedVersion, graph });
  return request(page, { type: 'workflow.publish', id, expectedVersion: draft.draftVersion });
}

async function main() {
  const base = resolve(tmpdir());
  const root = await mkdtemp(join(base, 'pi-pa-desktop-workflow-retry-'));
  const profile = join(root, 'profile');
  const projectPath = join(root, 'project');
  let fixture;
  let app;
  async function launch() {
    app = await electron.launch({
      executablePath: require('electron'), args: [repo], cwd: repo,
      env: { ...fixture.environment, PIPA_PROFILE_DIR: profile }, timeout: 20_000,
    });
    const page = await require('./workflow-window.cjs')(app);
    page.setDefaultTimeout(13_000);
    return page;
  }
  async function close() {
    if (!app) return;
    const child = app.process();
    try { await app.close(); }
    finally { if (child.exitCode === null && child.signalCode === null) child.kill(); app = undefined; }
  }
  try {
    await mkdir(projectPath);
    fixture = await createPiFixture(root);
    let page = await launch();
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, projectPath);
    await page.getByRole('button', { name: 'Открыть папку' }).click();
    await page.getByRole('button', { name: 'Новый чат', exact: true }).waitFor();
    const { projects: [project] } = await request(page, { type: 'snapshot' });
    const agent = await saveAgent(page, randomUUID(), 0, previousInstructions);
    const [agentRevision] = agent.revisions;
    const workflow = await saveWorkflow(page, randomUUID(), 0, agentRevision.id, task);
    const [revision] = workflow.revisions;
    const run = await request(page, { type: 'workflow.run.start', projectId: project.id,
      revisionId: revision.id, requestId: randomUUID(), input });
    const first = await fixture.waitFor(1);
    first.failKnown();

    const initial = await openRuns(page);
    await initial.step.getByRole('button', { name: 'Повторить шаг', exact: true }).waitFor();
    const failed = await request(page, { type: 'workflow.run.get', runId: run.id });
    const failedStep = failed.activations.find(step => step.nodeId === 'agent');
    assert.equal(failed.status, 'failed');
    assert.equal(failedStep.canRetry, true);
    assert.equal(failedStep.attempts.length, 1);
    assert.match(first.users[0], new RegExp(input));
    assert.match(first.users[0], new RegExp(task));
    assert.equal(fixture.count, 1);

    const updatedAgent = await saveAgent(page, agent.id, agent.draftVersion, newInstructions);
    await saveWorkflow(page, workflow.id, workflow.draftVersion, updatedAgent.revisions.at(-1).id, 'Задача второй ревизии');
    await close();
    page = await launch();
    const current = await openRuns(page);
    const retryButton = current.step.getByRole('button', { name: 'Повторить шаг', exact: true });
    const dialog = page.getByRole('dialog', { name: 'Повторить шаг', exact: true });
    await retryButton.click();
    await dialog.getByRole('button', { name: 'Отмена', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(fixture.count, 1);
    assert.deepEqual(await request(page, { type: 'workflow.run.get', runId: run.id }), failed);
    await retryButton.click();
    await dialog.getByRole('button', { name: 'Подтвердить повтор', exact: true }).click();
    const second = await fixture.waitFor(2);
    assert.deepEqual(second.users, first.users);
    assert.ok(second.context.some(entry => entry.text.includes(previousInstructions)));
    assert.ok(second.context.every(entry => !entry.text.includes(newInstructions)));
    second.reply(response);
    await current.detail.getByText(response, { exact: true }).waitFor();
    const finished = await request(page, { type: 'workflow.run.get', runId: run.id });
    assert.equal(finished.status, 'succeeded');
    assert.equal(finished.revisionId, revision.id);
    const accepted = finished.activations.find(step => step.id === failedStep.id);
    assert.deepEqual(accepted.attempts[0], failedStep.attempts[0]);
    assert.deepEqual(accepted.attempts.map(attempt => [attempt.number, attempt.status]), [[1, 'failed'], [2, 'succeeded']]);
    assert.notEqual(accepted.attempts[0].conversationId, accepted.attempts[1].conversationId);
    assert.equal(fixture.count, 2);

    await close();
    page = await launch();
    const restored = await openRuns(page);
    await restored.step.getByText('Попытки шага (2)', { exact: true }).click();
    await restored.step.getByRole('button', { name: 'Открыть чат попытки 1', exact: true }).click();
    await page.getByRole('list', { name: 'История чата' }).locator('.turn[data-status=failed]').waitFor();
    assert.deepEqual(await request(page, { type: 'workflow.run.get', runId: run.id }), finished);
    assert.equal(fixture.count, 2);
    console.log('Electron verified a confirmed retry of a known Pi failure, pinned input and revision, and both attempt histories after restart.');
  } finally {
    try { await close(); }
    finally {
      await fixture?.close();
      if (dirname(root) === base && basename(root).startsWith('pi-pa-desktop-workflow-retry-')) {
        await rm(root, { force: true, recursive: true, maxRetries: 3 });
      }
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
