const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { appendFile, copyFile, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, isAbsolute, join, relative, resolve, sep } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { _electron: electron } = require('playwright-core');
const { createPiFixture } = require('../../spikes/pi/r04.cjs');

const repo = resolve(__dirname, '../..');
const prefix = 'pi-pa-desktop-workflow-executable-check-';
const argument = 'Проверка с пробелами';
const stdout = 'PIPA_CHECK_FIXTURE_STDOUT';
const stderr = 'PIPA_CHECK_FIXTURE_STDERR';
const stdoutTail = 'PIPA_CHECK_FIXTURE_STDOUT_TAIL';
const marker = 'check-timeout-marker.txt';
const checkLabel = 'Локальная исполняемая проверка';
const fixtureSource = `using System;
using System.IO;
using System.Threading;

class WorkflowCheckFixture {
    static int Main(string[] args) {
        if (args.Length != 2 || args[1] != "${argument}") return 91;
        Console.WriteLine("${stdout}");
        Console.Error.WriteLine("${stderr}");
        switch (args[0]) {
            case "pass":
                Console.WriteLine(new String('x', 4096));
                Console.WriteLine("${stdoutTail}");
                return 0;
            case "fail": return 7;
            case "timeout":
                File.AppendAllText("${marker}", "hit\\n");
                Thread.Sleep(30000);
                return 0;
            default: return 92;
        }
    }
}
`;

async function buildCheckFixture(root) {
  const source = join(root, 'WorkflowCheckFixture.cs');
  const executable = join(root, 'WorkflowCheckFixture.exe');
  await writeFile(source, `\ufeff${fixtureSource}`, 'utf8');
  const compiler = join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const compilerResult = spawnSync(compiler, ['/nologo', '/target:exe', `/out:${executable}`, source], {
    shell: false, windowsHide: true, cwd: root, encoding: 'utf8', timeout: 15_000,
  });
  assert.ifError(compilerResult.error);
  assert.equal(compilerResult.status, 0, compilerResult.stdout + compilerResult.stderr);
  return executable;
}

function request(page, command) {
  return page.evaluate(input => window.piPa.request(input), command);
}

function screen(page, label) {
  return page.getByRole('navigation', { name: 'Разделы приложения' }).getByRole('button', { name: label, exact: true });
}

function runStatus(detail, label) {
  return detail.getByRole('status').and(detail.getByText(label, { exact: true }));
}

async function publish(page, executable, mode, { title = mode, editInUi = false } = {}) {
  const name = `Исполняемая проверка · ${title}`;
  const id = randomUUID();
  const executableCheck = { executable, args: [mode, argument], timeoutMs: mode === 'timeout' ? 2_500 : 10_000 };
  const graph = {
    name,
    nodes: [
      { id: 'start', kind: 'start', label: 'Начало', position: { x: 0, y: 120 }, detail: '' },
      { id: 'check', kind: 'check', label: checkLabel, position: { x: 200, y: 120 }, detail: '',
        ...(editInUi ? {} : { executableCheck }) },
      { id: 'pass_end', kind: 'end', label: 'Ветка успеха', position: { x: 400, y: 40 }, detail: '' },
      { id: 'fail_end', kind: 'end', label: 'Ветка ошибки', position: { x: 400, y: 120 }, detail: '' },
      { id: 'block_end', kind: 'end', label: 'Ветка блокировки', position: { x: 400, y: 200 }, detail: '' },
    ],
    edges: [
      { id: 'next', source: 'start', target: 'check', branch: 'next' },
      ...['pass', 'fail', 'block'].map(branch => ({ id: branch, source: 'check', target: `${branch}_end`, branch })),
    ],
  };
  const saved = await request(page, { type: 'workflow.save', id, expectedVersion: 0, graph });
  let published;
  if (editInUi) {
    await screen(page, 'Схемы').click();
    await page.getByRole('heading', { name, exact: true }).waitFor();
    await page.getByText(checkLabel, { exact: true }).and(page.locator('.react-flow__node .wf-step-caption strong')).click();
    const pane = page.getByRole('complementary', { name: 'Инспектор схемы', exact: true });
    await require('./choose-field.cjs')(pane.getByRole('combobox', { name: 'Вид проверки', exact: true }), { label: 'Запустить программу' });
    await pane.getByLabel('Путь к программе (.exe)', { exact: true }).fill(executable);
    await pane.getByLabel('Тайм-аут, мс', { exact: true }).fill(String(executableCheck.timeoutMs));
    for (const [index, value] of executableCheck.args.entries()) {
      await pane.getByRole('button', { name: 'Добавить аргумент', exact: true }).click();
      await pane.getByLabel(`Аргумент ${index + 1}`, { exact: true }).fill(value);
    }
    await page.getByRole('button', { name: 'Опубликовать', exact: true }).click();
    await page.getByText('Опубликована ревизия v1.', { exact: true }).waitFor();
    published = (await request(page, { type: 'workflow.list' })).workflows.find(workflow => workflow.id === id);
  } else {
    published = await request(page, { type: 'workflow.publish', id, expectedVersion: saved.draftVersion });
  }
  assert.equal(published.revisions.length, 1);
  const [revision] = published.revisions;
  assert.equal(revision.name, name);
  const immutable = await request(page, { type: 'workflow.revision.get', revisionId: revision.id });
  assert.deepEqual(immutable.graph.nodes.find(node => node.id === 'check').executableCheck, executableCheck);
  return immutable;
}

async function startWithTrust(page, projectId, revision, beforeConfirm) {
  const before = await request(page, { type: 'workflow.run.list', projectId });
  const input = `Проверка ${revision.name}`;
  await screen(page, 'Запуски').click();
  await page.getByRole('button', { name: 'Новый запуск', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Новый запуск workflow' });
  await require('./choose-field.cjs')(dialog.getByRole('combobox', { name: 'Ревизия схемы', exact: true }), revision.id);
  await dialog.getByRole('textbox', { name: 'Входные данные запуска', exact: true }).fill(input);
  await dialog.getByRole('button', { name: 'Запустить схему', exact: true }).click();
  const review = dialog.getByRole('region', { name: 'Исполняемые проверки', exact: true });
  const { executable, args, timeoutMs } = revision.graph.nodes.find(node => node.id === 'check').executableCheck;
  const sha256 = createHash('sha256').update(await readFile(executable)).digest('hex');
  await review.getByText(executable, { exact: true }).waitFor();
  await review.getByText(JSON.stringify(args), { exact: true }).waitFor();
  await review.getByText(`${timeoutMs} мс`, { exact: true }).waitFor();
  await review.getByText(sha256, { exact: true }).waitFor();
  assert.deepEqual(await request(page, { type: 'workflow.run.list', projectId }), before);
  await beforeConfirm?.();
  await dialog.getByRole('button', { name: 'Подтвердить и запустить', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  const detail = page.getByRole('region', { name: 'Ход выполнения', exact: true });
  await detail.getByRole('heading', { name: `${revision.name} · v1`, exact: true }).waitFor();
  return detail;
}

async function getRun(page, projectId, revision) {
  const { runs } = await request(page, { type: 'workflow.run.list', projectId });
  const relevant = runs.filter(run => run.revisionId === revision.id);
  assert.equal(relevant.length, 1);
  return request(page, { type: 'workflow.run.get', runId: relevant[0].id });
}

async function verifyExit(page, projectId, revision, branch, statusLabel, exitCode) {
  const detail = await startWithTrust(page, projectId, revision);
  await runStatus(detail, 'Завершено').waitFor();
  const run = await getRun(page, projectId, revision);
  assert.equal(run.status, 'succeeded');
  const check = run.activations.find(step => step.nodeId === 'check');
  assert.equal(check?.checkExecution?.status, branch, JSON.stringify(check?.checkExecution));
  await detail.getByText(statusLabel, { exact: true }).waitFor();
  assert.deepEqual(run.activations.map(step => [step.nodeId, step.branch]), [
    ['start', undefined], ['check', branch], [`${branch}_end`, undefined],
  ]);
  assert.equal(check.checkExecution.exitCode, exitCode);
  assert.ok(check.checkExecution.stdout.startsWith(stdout));
  assert.ok(!check.checkExecution.stdout.includes(stdoutTail));
  if (branch === 'pass') assert.equal(check.checkExecution.stdoutTruncated, true);
  await detail.getByText('Вывод проверки', { exact: true }).click();
  await detail.getByText(stdout, { exact: false }).waitFor();
  await detail.getByText(stderr, { exact: true }).waitFor();
  if (branch === 'pass') {
    await detail.getByText(stdoutTail, { exact: false }).waitFor();
    const result = await request(page, { type: 'workflow.check.output', runId: run.id, activationId: check.id });
    assert.equal(result.kind, 'workflow_check_output');
    assert.equal(result.runId, run.id);
    assert.equal(result.activationId, check.id);
    assert.ok(result.checkExecution.stdout.includes(stdoutTail));
    assert.notEqual(result.checkExecution.stdoutTruncated, true);
  }
}

async function verifyChangedExecutable(page, projectId, revision, executable, markerFile) {
  const detail = await startWithTrust(page, projectId, revision, () => appendFile(executable, 'changed-after-review'));
  await runStatus(detail, 'Завершено').waitFor();
  await detail.getByText('Запуск заблокирован', { exact: true }).waitFor();
  const run = await getRun(page, projectId, revision);
  assert.deepEqual(run.activations.map(step => [step.nodeId, step.branch]), [
    ['start', undefined], ['check', 'block'], ['block_end', undefined],
  ]);
  const execution = run.activations[1].checkExecution;
  assert.equal(execution.status, 'block');
  assert.equal(execution.reason, 'identity_changed');
  assert.equal(execution.exitCode, undefined);
  await assert.rejects(stat(markerFile), { code: 'ENOENT' });
}

async function launch(environment, profile, distribution) {
  const executablePath = distribution ? join(distribution, 'pi-pa.exe') : require('electron');
  const env = { ...environment, PIPA_PROFILE_DIR: profile };
  if (distribution) {
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === 'PATH' || key.toUpperCase() === 'PATHEXT') delete env[key];
    }
    const windows = Object.entries(env).find(([key]) => key.toUpperCase() === 'SYSTEMROOT')?.[1];
    assert.ok(windows, 'Windows system directory is unavailable.');
    env.PATH = join(windows, 'System32');
  }
  const app = await electron.launch({
    executablePath, args: distribution ? [] : [repo], cwd: distribution ?? repo, env, timeout: 20_000,
  });
  if (!distribution) return app;
  try {
    const installed = await app.evaluate(({ app }) => ({ executable: process.execPath, root: app.getAppPath() }));
    assert.equal(await realpath(installed.executable), await realpath(executablePath));
    assert.equal(await realpath(installed.root), await realpath(join(distribution, 'resources', 'app')));
    return app;
  } catch (error) {
    await closeApp(app);
    throw error;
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
  assert.equal(process.platform, 'win32');
  const [option, packagePath, ...unexpected] = process.argv.slice(2);
  assert.ok(option === undefined || (option === '--distribution' && packagePath && unexpected.length === 0),
    'Usage: node tests/desktop/workflow-executable-check.cjs [--distribution <package-outside-source-tree>]');
  const distribution = packagePath ? await realpath(resolve(packagePath)) : undefined;
  if (distribution) {
    const fromSource = relative(await realpath(repo), distribution);
    assert.ok(isAbsolute(fromSource) || fromSource.startsWith('..' + sep), 'Use a package outside the source tree.');
  }
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, prefix));
  const profile = join(root, 'profile');
  const project = join(root, 'project');
  const markerFile = join(project, marker);
  let fixture;
  let app;
  try {
    await mkdir(project);
    const executable = await buildCheckFixture(root);
    fixture = await createPiFixture(root);
    app = await launch(fixture.environment, profile, distribution);
    let page = await require('./workflow-window.cjs')(app);
    page.setDefaultTimeout(13_000);
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, project);
    await page.getByRole('button', { name: 'Открыть папку' }).click();
    await page.getByRole('button', { name: 'Новый чат', exact: true }).waitFor();
    const { projects } = await request(page, { type: 'snapshot' });
    assert.equal(projects.length, 1);
    const projectId = projects[0].id;

    const pass = await publish(page, executable, 'pass', { editInUi: true });
    const fail = await publish(page, executable, 'fail');
    const timeout = await publish(page, executable, 'timeout');
    const changedExecutable = join(root, 'ChangedWorkflowCheckFixture.exe');
    await copyFile(executable, changedExecutable);
    const changed = await publish(page, changedExecutable, 'timeout', { title: 'изменённый файл' });
    await assert.rejects(request(page, { type: 'workflow.run.start', projectId, revisionId: timeout.id,
      requestId: randomUUID(), input: 'Без подтверждения' }));
    await verifyExit(page, projectId, pass, 'pass', 'Проверка пройдена', 0);
    await verifyExit(page, projectId, fail, 'fail', 'Проверка не пройдена', 7);
    await verifyChangedExecutable(page, projectId, changed, changedExecutable, markerFile);

    const detail = await startWithTrust(page, projectId, timeout, () => assert.rejects(stat(markerFile), { code: 'ENOENT' }));
    await runStatus(detail, 'Исход неизвестен').waitFor();
    await detail.getByText('Исход проверки неизвестен', { exact: true }).waitFor();
    assert.equal(await readFile(markerFile, 'utf8'), 'hit\n');
    const interrupted = await getRun(page, projectId, timeout);
    assert.equal(interrupted.status, 'interrupted');
    assert.deepEqual(interrupted.activations.map(step => step.nodeId), ['start', 'check']);
    const check = interrupted.activations[1];
    assert.equal(check.status, 'interrupted');
    assert.equal(check.checkExecution.status, 'unknown');
    assert.equal(check.branch, undefined);
    assert.equal(check.canRetry, undefined);

    await closeApp(app);
    app = undefined;
    app = await launch(fixture.environment, profile, distribution);
    page = await require('./workflow-window.cjs')(app);
    page.setDefaultTimeout(13_000);
    await screen(page, 'Запросы').click();
    const inbox = page.getByRole('region', { name: 'Восстановление работы', exact: true });
    const card = inbox.getByRole('listitem').filter({ hasText: 'Исход проверки неизвестен' });
    await card.waitFor();
    assert.equal(await inbox.getByRole('listitem').count(), 1);
    assert.deepEqual(await request(page, { type: 'recovery.list', projectId }), {
      kind: 'recovery_inbox', truncated: false, items: [
        { kind: 'workflow_check', projectId, runId: interrupted.id, activationId: check.id, status: 'unknown' },
      ],
    });
    await card.getByRole('button', { name: 'Открыть запуск', exact: true }).click();
    const opened = page.getByRole('region', { name: 'Ход выполнения', exact: true });
    await opened.getByRole('heading', { name: `${timeout.name} · v1`, exact: true }).waitFor();
    await runStatus(opened, 'Исход неизвестен').waitFor();
    assert.equal(await opened.getByRole('button', { name: 'Повторить шаг', exact: true }).count(), 0);
    await delay(3_000);
    assert.deepEqual(await getRun(page, projectId, timeout), interrupted);
    assert.equal(await readFile(markerFile, 'utf8'), 'hit\n');
    assert.equal(fixture.count, 0);
    console.log('Electron verified explicit executable trust, exact pass/fail branches and persistent timeout outcome without replay.');
  } finally {
    try { await closeApp(app); }
    finally {
      await fixture?.close();
      const checkedRoot = await realpath(root);
      assert.equal(dirname(checkedRoot), base);
      assert.ok(basename(checkedRoot).startsWith(prefix));
      await rm(checkedRoot, { force: true, recursive: true, maxRetries: 3 });
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
