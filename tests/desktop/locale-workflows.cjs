const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdir, mkdtemp, realpath, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const { _electron: electron } = require('playwright-core');

const repo = resolve(__dirname, '../..');
const prefix = 'pi-pa-desktop-workflow-locale-';
const name = 'Схема локализации';
const input = 'Входные данные + original input';
const endLabel = 'Завершить проверку';
const systemKeys = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'OS', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS',
]);

const goto = (page, screen, locale = 'en') => page
  .getByRole('navigation', { name: locale === 'en' ? 'Application sections' : 'Разделы приложения' })
  .getByRole('button', { name: screen, exact: true }).click();
const request = (page, command) => page.evaluate(value => window.piPa.request(value), command);

async function createWorkflow(page) {
  await goto(page, 'Workflows');
  await page.getByRole('heading', { name: 'Create a workflow', exact: true }).waitFor();
  await page.getByRole('button', { name: /New workflow$/ }).click();
  const field = page.getByRole('textbox', { name: 'Workflow name', exact: true });
  await field.fill(name);
  const canvas = page.locator('.react-flow');
  await canvas.getByRole('button', { name: 'Zoom in', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Add node Condition', exact: true }).click();
  await page.getByRole('combobox', { name: 'Data source', exact: true }).waitFor();
  await page.getByRole('textbox', { name: 'Node name', exact: true }).fill('Ветвление проверки');
  await page.getByRole('button', { name: 'Validate', exact: true }).click();
  await page.getByRole('alert').getByText('The Start node cannot reach “Ветвление проверки”.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Delete node', exact: true }).click();
  await canvas.locator('.react-flow__node[data-id=end] .wf-step-caption strong').click();
  await page.getByRole('textbox', { name: 'Node name', exact: true }).fill(endLabel);
  await page.getByRole('button', { name: 'Validate', exact: true }).click();
  await page.getByText('Validation passed.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  await page.getByText('Revision v1 published.', { exact: true }).waitFor();
  const { workflows } = await request(page, { type: 'workflow.list' });
  assert.equal(workflows.length, 1);
  const revision = await request(page, { type: 'workflow.revision.get', revisionId: workflows[0].revisions[0].id });
  assert.equal(revision.graph.name, name);
  assert.equal(revision.graph.nodes.find(node => node.kind === 'end').label, endLabel);
  assert.deepEqual(revision.graph.edges, [{ id: 'initial', source: 'start', target: 'end', branch: 'next' }]);
  return revision;
}

async function runWorkflow(app, page, revision, projectId) {
  await goto(page, 'Runs');
  await page.getByRole('button', { name: 'New run', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New workflow run', exact: true });
  await require('./choose-field.cjs')(dialog.getByRole('combobox', { name: 'Workflow revision' }),{ label: `${name} · v1` });
  await dialog.getByRole('textbox', { name: 'Run input', exact: true }).fill(input);
  await dialog.getByRole('button', { name: 'Run workflow', exact: true }).click();
  const progress = page.getByRole('region', { name: 'Run progress', exact: true });
  await progress.locator(':scope > p[role=status]').filter({ hasText: /^Completed$/ }).waitFor();
  await progress.getByRole('heading', { name: `${name} · v1`, exact: true }).waitFor();
  await progress.getByRole('list', { name: 'Run steps', exact: true }).getByText(endLabel, { exact: true }).waitFor();
  await progress.getByText('Run input', { exact: true }).click();
  assert.equal(await progress.locator('pre').filter({ hasText: input }).textContent(), input);
  await app.evaluate(({ dialog }) => {
    dialog.showSaveDialog = async (_window, options) => {
      globalThis.piPaLocaleTestSave = { title: options.title, buttonLabel: options.buttonLabel };
      return { canceled: true, filePath: undefined };
    };
  });
  await progress.getByRole('button', { name: 'Export JSON', exact: true }).click();
  await progress.getByText('Export cancelled.', { exact: true }).waitFor();
  assert.deepEqual(await app.evaluate(() => globalThis.piPaLocaleTestSave), { title: 'Save run snapshot', buttonLabel: 'Save' });
  const { runs } = await request(page, { type: 'workflow.run.list', projectId });
  assert.equal(runs.length, 1);
  const run = await request(page, { type: 'workflow.run.get', runId: runs[0].id });
  assert.equal(run.revisionId, revision.id);
  assert.equal(run.input, input);
  assert.equal(run.status, 'succeeded');
  assert.deepEqual(run.activations.map(step => step.kind), ['start', 'end']);
  assert.deepEqual((await request(page, { type: 'snapshot' })).turns, []);
}

async function close(app) {
  if (!app) return;
  const child = app.process();
  const deadline = AbortSignal.timeout(20_000);
  try { await Promise.race([app.close(), once(deadline, 'abort').then(() => { throw new Error('Electron quit timed out.'); })]); }
  finally { if (child.exitCode === null && child.signalCode === null) child.kill(); }
}

async function main() {
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, prefix));
  const project = join(root, 'project');
  const agentDir = join(root, 'isolated-pi');
  const system = Object.fromEntries(Object.entries(process.env).filter(([key]) => systemKeys.has(key.toUpperCase())));
  let app;
  try {
    await Promise.all([mkdir(project), mkdir(agentDir)]);
    app = await electron.launch({
      executablePath: require('electron'), args: [repo], cwd: repo, timeout: 20_000,
      env: { ...system, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', PIPA_PROFILE_DIR: join(root, 'profile') },
    });
    const page = await require('./workflow-window.cjs')(app);
    page.setDefaultTimeout(10_000);
    await goto(page, 'Настройки', 'ru');
    await page.getByRole('group', { name: 'Язык интерфейса', exact: true }).getByRole('button', { name: 'English' }).click();
    await page.locator('html[lang=en]').waitFor();
    await page.getByRole('button', { name: 'Back to workspace', exact: true }).click();
    await app.evaluate(({ dialog }, folder) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] }); }, project);
    await page.getByRole('button', { name: 'Open folder', exact: true }).click();
    await page.getByRole('heading', { name: basename(project), exact: true }).waitFor();
    const { projects } = await request(page, { type: 'snapshot' });
    assert.equal(projects.length, 1);
    const revision = await createWorkflow(page);
    await runWorkflow(app, page, revision, projects[0].id);
    await goto(page, 'Requests');
    await page.getByRole('heading', { name: 'Requests', exact: true }).waitFor();
    await page.getByText('No pending decisions.', { exact: true }).waitFor();
    await page.getByRole('region', { name: 'Pi questions', exact: true }).waitFor();
    await page.getByRole('region', { name: 'Recovery', exact: true }).waitFor();
    await goto(page, 'Settings');
    await page.getByRole('group', { name: 'Interface language', exact: true }).getByRole('button', { name: 'Русский' }).click();
    await page.getByRole('button', { name: 'Выйти из настроек', exact: true }).click();
    await goto(page, 'Запуски', 'ru');
    const progress = page.getByRole('region', { name: 'Ход выполнения', exact: true });
    await progress.locator(':scope > p[role=status]').filter({ hasText: /^Завершено$/ }).waitFor();
    await progress.getByRole('heading', { name: `${name} · v1`, exact: true }).waitFor();
    await progress.getByText('Входные данные', { exact: true }).click();
    assert.equal(await progress.locator('pre').filter({ hasText: input }).textContent(), input);
    console.log('Verified English workflow editor, validation, publish, no-Pi run and requests, with original graph and input preserved in Russian.');
  } finally {
    try { await close(app); }
    finally {
      const owned = await realpath(root);
      if (dirname(owned) === base && basename(owned).startsWith(prefix)) {
        await rm(owned, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
