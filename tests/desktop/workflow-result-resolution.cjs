const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { mkdir, mkdtemp, readFile, realpath, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, join, relative, resolve } = require('node:path');
const { _electron: electron } = require('playwright-core');
const { createPiFixture } = require('../../spikes/pi/r04.cjs');

const repo = resolve(__dirname, '../..');
const prefix = 'pi-pa-desktop-result-resolution-';
const edited = '{"summary":"Исправленный результат"}';
const broken = '```json\n{"summary":"Черновой результат"}\n```';
const failed = JSON.stringify({ verdict: 'FAIL', summary: 'Замечание осталось', findings: [], artifacts: [] });
const stepLabel = 'Проверяемый шаг';
const request = (page, input) => page.evaluate(command => window.piPa.request(command), input);
const runDetails = page => page.getByRole('region', { name: 'Ход выполнения', exact: true });

async function seed(page, projectId, resultFormat, reviewPolicy) {
  const agent = await request(page, { type: 'agent.save', id: randomUUID(), expectedVersion: 0,
    settings: { name: 'Автор результата', description: '', model: 'default', thinking: 'default', avatar: 'grid', avatarTone: 'iris',
      instructions: '', piTools: [], mcpTools: [] } });
  const revision = (await request(page, { type: 'agent.publish', id: agent.id, expectedVersion: agent.draftVersion })).revisions[0];
  const name = resultFormat === 'json' ? 'Исправление формата' : 'Строгий ревизор';
  const nodes = [
    { id: 'start', kind: 'start', label: 'Начало', position: { x: 0, y: 120 }, detail: '' },
    { id: 'step', kind: 'agent', label: stepLabel, position: { x: 200, y: 120 }, detail: 'Проверь результат.',
      agentRevisionId: revision.id, resultFormat, ...(reviewPolicy ? { reviewPolicy } : {}) },
    { id: 'approval', kind: 'approval', label: 'Вопрос о результате', position: { x: 400, y: 120 }, detail: 'Принять проверку?' },
    { id: 'end', kind: 'end', label: 'Финиш', position: { x: 600, y: 120 }, detail: '' },
  ];
  const edges = [
    { id: 'one', source: 'start', target: 'step', branch: 'next' }, { id: 'two', source: 'step', target: 'approval', branch: 'next' },
    { id: 'accept', source: 'approval', target: 'end', branch: 'approve' }, { id: 'decline', source: 'approval', target: 'end', branch: 'reject' },
  ];
  const saved = await request(page, { type: 'workflow.save', id: randomUUID(), expectedVersion: 0, graph: { name, nodes, edges } });
  const published = await request(page, { type: 'workflow.publish', id: saved.id, expectedVersion: saved.draftVersion });
  return request(page, { type: 'workflow.run.start', projectId, revisionId: published.revisions[0].id, requestId: randomUUID(), input: 'Проверка' });
}

async function correction(page, fixture, projectId) {
  const original = await seed(page, projectId, 'json');
  (await fixture.waitFor(1)).reply(broken);
  await page.getByRole('navigation', { name: 'Разделы приложения' }).getByRole('button', { name: 'Запуски', exact: true }).click();
  const detail = runDetails(page);
  await detail.getByRole('button', { name: 'Исправить результат', exact: true }).click();
  const before = await request(page, { type: 'workflow.run.get', runId: original.id });
  const dialog = page.getByRole('dialog', { name: 'Исправить результат', exact: true });
  await dialog.getByRole('textbox', { name: 'Исправленный JSON', exact: true }).fill(edited);
  await dialog.getByRole('button', { name: 'Сохранить исправление', exact: true }).click();
  await detail.getByRole('region', { name: 'Исправленный результат', exact: true }).getByText(edited, { exact: true }).waitFor();
  await detail.getByRole('region', { name: 'Исходный результат', exact: true }).getByText(broken, { exact: true }).waitFor();
  const after = await request(page, { type: 'workflow.run.get', runId: original.id });
  assert.equal(after.status, 'waiting_approval');
  assert.equal(after.activations[1].turnId, before.activations[1].turnId);
  assert.deepEqual(after.approvals[0].evidence, { kind: 'agent_text', text: edited, turnId: before.activations[1].turnId });
  assert.equal(fixture.count, 1);
  return after;
}

async function partial(page, fixture, projectId) {
  const original = await seed(page, projectId, 'verdict', 'require_pass');
  (await fixture.waitFor(2)).reply(failed);
  await page.getByRole('list', { name: 'Список запусков', exact: true })
    .getByRole('button', { name: /Строгий ревизор/ }).click();
  const detail = runDetails(page);
  await detail.getByRole('button', { name: 'Принять частичный результат', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Принять частичный результат', exact: true });
  await dialog.getByRole('button', { name: 'Подтвердить частичное принятие', exact: true }).click();
  await detail.getByRole('status').and(detail.getByText('Принят частичный результат', { exact: true })).waitFor();
  await detail.getByText('Запись о частичном принятии', { exact: true }).waitFor();
  const accepted = await request(page, { type: 'workflow.run.get', runId: original.id });
  assert.equal(accepted.status, 'accepted_partial');
  assert.deepEqual(accepted.activations.map(item => item.kind), ['start', 'agent']);
  assert.deepEqual(accepted.approvals, []);
  assert.equal(accepted.partialAcceptance.turnId, accepted.activations[1].turnId);
  assert.equal(fixture.count, 2);
  return accepted;
}

async function main() {
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, prefix));
  const project = join(root, 'project');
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
    await mkdir(project);
    fixture = await createPiFixture(root);
    const page = await launch();
    await app.evaluate(({ dialog }, folder) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] }); }, project);
    await page.getByRole('button', { name: 'Открыть папку' }).click();
    await page.getByRole('button', { name: 'Новый чат', exact: true }).waitFor();
    const { projects } = await request(page, { type: 'snapshot' });
    const changed = await correction(page, fixture, projects[0].id);
    const accepted = await partial(page, fixture, projects[0].id);
    const path = join(root, 'partial-result.json');
    await app.evaluate(({ dialog }, path) => { dialog.showSaveDialog = async () => ({ canceled: false, filePath: path }); }, path);
    await runDetails(page).getByRole('button', { name: 'Экспортировать JSON', exact: true }).click();
    await runDetails(page).getByText(/Снимок сохранён в файл partial-result\.json/).waitFor();
    const exported = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(exported.run.status, 'accepted_partial');
    assert.deepEqual(exported.partialAcceptance, accepted.partialAcceptance);
    await app.close();
    app = undefined;
    const reopened = await launch();
    assert.deepEqual(await request(reopened, { type: 'workflow.run.get', runId: changed.id }), changed);
    assert.deepEqual(await request(reopened, { type: 'workflow.run.get', runId: accepted.id }), accepted);
    assert.equal(fixture.count, 2);
    console.log('Electron verified manually corrected JSON and strict FAIL accepted as partial, without Pi replay or downstream approval bypass.');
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
