const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { mkdtemp, readFile, readdir, realpath, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, isAbsolute, join, relative, resolve, sep } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { _electron: electron } = require('playwright-core');
const { createPiFixture } = require('../../spikes/pi/r04.cjs');
const { closeApp, file, gitFixture, request, seed } = require('./project-worktree.cjs');

const repo = resolve(__dirname, '../..');
const prefix = 'pi-pa-desktop-workflow-parallel-';
const laneTasks = ['FIXTURE_PARALLEL_LANE_ONE', 'FIXTURE_PARALLEL_LANE_TWO'];
const fileContents = ['FIRST_PRIVATE_WORKTREE_BYTES', 'SECOND_PRIVATE_WORKTREE_BYTES'];
const results = ['RESULT_FIRST_PARALLEL_LANE', 'RESULT_SECOND_PARALLEL_LANE'];

async function createWorktree(page, source) {
  const preview = await request(page, { type: 'project.worktree.preview', projectId: source.id });
  const result = await request(page, { type: 'project.worktree.create', projectId: source.id, previewId: preview.previewId,
    baseOid: preview.baseOid, requestId: randomUUID() });
  assert.equal(result.status, 'ready');
  const snapshot = await request(page, { type: 'snapshot' });
  const project = snapshot.projects.find(item => item.id === result.worktree.projectId);
  assert.ok(project);
  return { ...project, baseOid: preview.baseOid };
}

async function publishRevision(page) {
  const agentId = randomUUID();
  const settings = { name: 'Чтение из рабочей копии', description: '', model: 'default', thinking: 'default',
    avatar: 'initials', avatarTone: 'fern', instructions: 'Use only the code-reading task you receive.', piTools: ['read'], mcpTools: [] };
  const saved = await request(page, { type: 'agent.save', id: agentId, expectedVersion: 0, settings });
  const agent = await request(page, { type: 'agent.publish', id: agentId, expectedVersion: saved.draftVersion });
  const agentRevisionId = agent.revisions[0].id;
  const nodes = [
    { id: 'start', kind: 'start', label: 'Начало', position: { x: 0, y: 120 }, detail: '' },
    { id: 'fanout', kind: 'fanout', label: 'Разделить', position: { x: 220, y: 120 }, detail: '' },
    { id: 'first', kind: 'agent', label: 'Первая копия', position: { x: 440, y: 20 }, detail: laneTasks[0], agentRevisionId },
    { id: 'second', kind: 'agent', label: 'Вторая копия', position: { x: 440, y: 220 }, detail: laneTasks[1], agentRevisionId },
    { id: 'join', kind: 'join', label: 'Собрать результаты', position: { x: 660, y: 120 }, detail: '' },
    { id: 'end', kind: 'end', label: 'Завершить', position: { x: 880, y: 120 }, detail: '' },
  ];
  const edges = [
    ['start', 'fanout', 'next'], ['fanout', 'first', 'lane_1'], ['fanout', 'second', 'lane_2'],
    ['first', 'join', 'next'], ['second', 'join', 'next'], ['join', 'end', 'next'],
  ].map(([source, target, branch], index) => ({ id: `edge-${index}`, source, target, branch }));
  const id = randomUUID();
  const workflow = await request(page, { type: 'workflow.save', id, expectedVersion: 0,
    graph: { name: 'Одна проверка в двух проектах', nodes, edges } });
  const published = await request(page, { type: 'workflow.publish', id, expectedVersion: workflow.draftVersion });
  return published.revisions[0];
}

function callsForLanes(calls) {
  return laneTasks.map(task => {
    const call = calls.find(candidate => candidate.users.some(text => text.includes(task)));
    assert.ok(call, `Pi request matching ${task} is missing.`);
    return call;
  });
}

async function waitForStep(page, runId, nodeId, status) {
  await page.waitForFunction(async ({ runId, nodeId, status }) => {
    const run = await window.piPa.request({ type: 'workflow.run.get', runId });
    return run.activations.some(step => step.nodeId === nodeId && step.status === status);
  }, { runId, nodeId, status });
}

async function readCwd(profile, conversationId) {
  const dir = join(profile, 'sessions', conversationId);
  const files = (await readdir(dir)).filter(name => name.endsWith('.jsonl'));
  assert.equal(files.length, 1);
  const firstLine = (await readFile(join(dir, files[0]), 'utf8')).split('\n', 1)[0];
  return realpath(JSON.parse(firstLine).cwd);
}

async function main() {
  const [option, packagePath, ...unexpected] = process.argv.slice(2);
  assert.ok(option === undefined || (option === '--distribution' && packagePath && unexpected.length === 0));
  const distribution = packagePath && await realpath(resolve(packagePath));
  let gitPath;
  if (distribution) {
    const fromSource = relative(await realpath(repo), distribution);
    assert.ok(isAbsolute(fromSource) || fromSource === '..' || fromSource.startsWith(`..${sep}`));
    const system = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
    const installedGit = execFileSync(join(system, 'where.exe'), ['git.exe'], { encoding: 'utf8', windowsHide: true }).trim().split(/\r?\n/, 1)[0];
    gitPath = `${system};${dirname(await realpath(installedGit))}`;
  }
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, prefix));
  const profile = join(root, 'profile');
  const sourceRoot = join(root, 'Исходный Git для workflow');
  let fixture;
  let app;
  async function launch() {
    const env = { ...fixture.environment, PIPA_PROFILE_DIR: profile };
    if (distribution) {
      for (const key of Object.keys(env)) if (/^(path|pathext)$/i.test(key)) delete env[key];
      env.PATH = gitPath;
    }
    app = await electron.launch({ executablePath: distribution ? join(distribution, 'pi-pa.exe') : require('electron'),
      args: distribution ? [] : [repo], cwd: distribution || repo, env, timeout: 20_000 });
    if (distribution) {
      const installed = await app.evaluate(({ app }) => ({ root: app.getAppPath(), executable: process.execPath, path: process.env.PATH }));
      assert.equal(await realpath(installed.root), await realpath(join(distribution, 'resources', 'app')));
      assert.equal(await realpath(installed.executable), await realpath(join(distribution, 'pi-pa.exe')));
      assert.equal(installed.path, gitPath);
    }
    const page = await require('./workflow-window.cjs')(app);
    page.setDefaultTimeout(15_000);
    return page;
  }
  try {
    fixture = await createPiFixture(root);
    await seed(sourceRoot, gitFixture(sourceRoot, fixture.environment));
    const page = await launch();
    const source = await request(page, { type: 'project.create', root: sourceRoot });
    const worktrees = [await createWorktree(page, source), await createWorktree(page, source)];
    assert.notEqual(worktrees[0].root, worktrees[1].root);
    assert.equal(worktrees[0].baseOid, worktrees[1].baseOid);
    await Promise.all(worktrees.map(({ root }, index) => writeFile(join(root, file), `${fileContents[index]}\n`)));
    const revision = await publishRevision(page);
    await page.reload();
    await page.getByRole('navigation', { name: 'Разделы приложения' }).getByRole('button', { name: 'Запуски', exact: true }).click();
    await page.getByRole('button', { name: 'Новый запуск', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Новый запуск workflow' });
    await dialog.getByRole('combobox', { name: 'Ревизия схемы', exact: true }).selectOption(revision.id);
    const start = dialog.getByRole('button', { name: 'Запустить схему', exact: true });
    const first = dialog.getByRole('combobox', { name: 'Рабочая копия для ветки 1', exact: true });
    const second = dialog.getByRole('combobox', { name: 'Рабочая копия для ветки 2', exact: true });
    await first.waitFor();
    assert.equal(await start.isDisabled(), true);
    await first.selectOption(worktrees[0].id);
    await second.selectOption(worktrees[1].id);
    await dialog.getByText(worktrees[0].baseOid, { exact: true }).waitFor();
    await dialog.getByRole('textbox', { name: 'Входные данные запуска', exact: true }).fill('PIPA_LOCAL_PARALLEL_INPUT');
    await start.click();
    await dialog.waitFor({ state: 'hidden' });

    const live = callsForLanes(await Promise.all([fixture.waitFor(1), fixture.waitFor(2)]));
    const { runs: [summary] } = await request(page, { type: 'workflow.run.list', projectId: source.id });
    assert.equal(summary.status, 'running');
    assert.equal(fixture.count, 2);
    live.forEach((call, index) => call.toolCall(`read_lane_${index + 1}`, 'read', { path: file }));
    const continued = callsForLanes(await Promise.all([fixture.waitFor(3), fixture.waitFor(4)]));
    continued.forEach((call, index) => {
      const read = call.context.find(entry => entry.role === 'tool')?.text;
      assert.match(read, new RegExp(fileContents[index]));
      assert.doesNotMatch(read, new RegExp(fileContents[1 - index]));
    });

    continued[1].reply(results[1]);
    await waitForStep(page, summary.id, 'second', 'succeeded');
    const half = await request(page, { type: 'workflow.run.get', runId: summary.id });
    assert.equal(half.status, 'running');
    assert.equal(half.parallel.status, 'running');
    continued[0].reply(results[0]);
    await page.waitForFunction(async runId => (await window.piPa.request({ type: 'workflow.run.get', runId })).status === 'succeeded', summary.id);
    const detail = page.getByRole('region', { name: 'Ход выполнения' });
    await detail.getByRole('status').and(detail.getByText('Завершено', { exact: true })).first().waitFor();
    const finished = await request(page, { type: 'workflow.run.get', runId: summary.id });
    assert.equal(finished.status, 'succeeded');
    assert.equal(finished.parallel.status, 'succeeded');
    assert.equal(finished.parallel.baseOid, worktrees[0].baseOid);
    assert.deepEqual(finished.parallel.lanes.map(lane => lane.projectId), worktrees.map(worktree => worktree.id));
    const steps = finished.parallel.lanes.map(lane => finished.activations.find(step => step.id === lane.activationId));
    assert.deepEqual(steps.map(step => step.text), results);
    assert.notEqual(steps[0].conversationId, steps[1].conversationId);
    assert.deepEqual(await Promise.all(steps.map(step => readCwd(profile, step.conversationId))),
      await Promise.all(worktrees.map(project => realpath(project.root))));
    const exportPath = join(root, 'parallel-run.json');
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath });
    }, exportPath);
    await detail.getByRole('button', { name: 'Экспортировать JSON', exact: true }).click();
    await detail.getByText(/^Снимок сохранён в файл/).waitFor();
    const runExport = JSON.parse(await readFile(exportPath, 'utf8'));
    assert.deepEqual(runExport.parallel, finished.parallel);
    assert.deepEqual(runExport.activations.filter(step => step.output).map(step => step.output.text), results);
    await page.getByRole('button', { name: 'Открыть чат ветки 2', exact: true }).click();
    await page.getByRole('heading', { name: 'Вторая копия', exact: true }).waitFor();
    await page.getByRole('list', { name: 'История чата', exact: true }).getByText(results[1], { exact: true }).waitFor();

    await closeApp(app);
    app = undefined;
    const reopened = await launch();
    const restored = await request(reopened, { type: 'workflow.run.get', runId: finished.id });
    assert.deepEqual(restored.parallel, finished.parallel);
    assert.deepEqual(restored.activations.map(step => step.text), finished.activations.map(step => step.text));
    await delay(350);
    assert.equal(fixture.count, 4);
    console.log('Electron verified two live Pi lanes in separate Git worktrees, reverse completion, ordered join, export and quiet restart.');
  } finally {
    try { await closeApp(app); }
    finally {
      await fixture?.close();
      const target = await realpath(root);
      if (dirname(target) === temp && basename(target).startsWith(prefix)) {
        await rm(target, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
