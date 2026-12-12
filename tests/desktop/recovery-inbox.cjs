const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { mkdir, mkdtemp, readFile, rm, stat, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { _electron: electron } = require('playwright-core');
const { Store } = require('../../dist/packages/core/store.js');
const { createPiFixture } = require('../../spikes/pi/r04.cjs');

const repo = resolve(__dirname, '../..');
const hash = text => createHash('sha256').update(text).digest('hex');
const oldBytes = 'Исходная рабочая версия.\n';
const runInput = 'Данные прерванного запуска';
const runName = 'Прерванный локальный запуск';
const file = 'src/missing.txt';

async function seed(profile, projectRoot) {
  await mkdir(profile);
  await mkdir(join(projectRoot, 'src'), { recursive: true });
  const filename = join(profile, 'state.sqlite');
  const store = new Store(filename);
  const project = store.project(projectRoot, 'Проект восстановления');
  const chat = store.newConversation(project.id);
  const id = randomUUID();
  let affected;
  let newer;
  try {
    store.setConversationRuntimeFence(chat.id, 'blocked');
    store.saveWorkflow(id, 0, {
      name: runName,
      nodes: [
        { id: 'start', kind: 'start', label: 'Начало', position: { x: 0, y: 1 }, detail: '' },
        { id: 'end', kind: 'end', label: 'Финиш', position: { x: 20, y: 1 }, detail: '' },
      ],
      edges: [{ id: 'next', source: 'start', target: 'end', branch: 'next' }],
    });
    const revision = store.publishWorkflow(id, 1).revisions[0];
    affected = store.workflowRuns.start({ type: 'workflow.run.start', projectId: project.id,
      revisionId: revision.id, requestId: randomUUID(), input: runInput });
    newer = store.workflowRuns.start({ type: 'workflow.run.start', projectId: project.id,
      revisionId: revision.id, requestId: randomUUID(), input: 'Более новый завершённый запуск' });
    store.workflowRuns.advance(newer, () => false);
  } finally { store.close(); }
  const previewId = randomUUID();
  const stage = join(projectRoot, 'src', `.pi-pa-revert-${previewId}`);
  await mkdir(stage);
  await writeFile(join(stage, 'original'), oldBytes);
  const db = new DatabaseSync(filename);
  try {
    db.prepare("UPDATE workflow_runs SET status = 'interrupted', node_id = NULL WHERE id = ?").run(affected);
    db.prepare(`INSERT INTO project_file_reverts (project_id, preview_id, request_id, path, before_hash, after_hash, status)
      VALUES (?, ?, ?, ?, ?, ?, 'moving')`).run(project.id, previewId, randomUUID(), file, hash(oldBytes), hash('Отличается от старого файла.'));
  } finally { db.close(); }
  return { affected, chat, project, recoveryPath: `src/.pi-pa-revert-${previewId}/original`, filename };
}

async function main() {
  const base = resolve(tmpdir());
  const root = await mkdtemp(join(base, 'pi-pa-desktop-recovery-'));
  const profile = join(root, 'profile');
  const projectRoot = join(root, 'project');
  let app;
  let fixture;
  try {
    const saved = await seed(profile, projectRoot);
    fixture = await createPiFixture(root);
    app = await electron.launch({ executablePath: require('electron'), args: [repo], cwd: repo,
      env: { ...fixture.environment, PIPA_PROFILE_DIR: profile }, timeout: 20_000 });
    const page = await require('./workflow-window.cjs')(app);
    page.setDefaultTimeout(13_000);
    const requests = page.getByRole('navigation', { name: 'Разделы приложения' }).getByRole('button', { name: 'Запросы', exact: true });
    await requests.click();
    const inbox = page.getByRole('region', { name: 'Восстановление работы', exact: true });
    await inbox.getByText(saved.recoveryPath, { exact: true }).waitFor();
    await inbox.getByText('Рабочий файл отсутствует по этому пути.', { exact: true }).waitFor();
    assert.equal(await inbox.getByRole('listitem').count(), 3);
    const response = await page.evaluate(projectId => window.piPa.request({ type: 'recovery.list', projectId }), saved.project.id);
    assert.equal(response.kind, 'recovery_inbox');
    assert.equal(response.items.length, 3);
    assert.ok(response.items.every(item => item.projectId === saved.project.id));
    assert.ok(!JSON.stringify(response).includes(projectRoot));
    await inbox.getByRole('button', { name: 'Открыть запуск', exact: true }).click();
    const detail = page.getByRole('region', { name: 'Ход выполнения', exact: true });
    await detail.getByRole('status').and(detail.getByText('Исход неизвестен', { exact: true })).waitFor();
    await detail.getByText('Входные данные', { exact: true }).click();
    await detail.getByText(runInput, { exact: true }).waitFor();
    await requests.click();
    await inbox.getByRole('button', { name: 'Открыть чат', exact: true }).click();
    await page.getByRole('heading', { name: saved.chat.title, exact: true }).waitFor();
    assert.equal(fixture.count, 0);
    assert.equal(await readFile(join(projectRoot, saved.recoveryPath), 'utf8'), oldBytes);
    await assert.rejects(stat(join(projectRoot, file)), { code: 'ENOENT' });
    const db = new DatabaseSync(saved.filename, { readOnly: true });
    try { assert.equal(db.prepare('SELECT status FROM project_file_reverts').get().status, 'moving'); }
    finally { db.close(); }
    console.log('Electron verified recovery navigation for interrupted run, blocked Pi and a missing project file without replay or writes.');
  } finally {
    const child = app?.process();
    try { await app?.close(); }
    finally {
      if (child && child.exitCode === null && child.signalCode === null) child.kill();
      await fixture?.close();
      if (dirname(root) === base && basename(root).startsWith('pi-pa-desktop-recovery-')) {
        await rm(root, { force: true, recursive: true, maxRetries: 3 });
      }
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
