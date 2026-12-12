const assert = require('node:assert/strict');
const { mkdir, mkdtemp, readFile, realpath, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, isAbsolute, join, relative, resolve, sep } = require('node:path');
const { _electron: electron } = require('playwright-core');
const { createPiFixture } = require('../../spikes/pi/r04.cjs');

const repo = resolve(__dirname, '../..');
const prefix = 'pi-pa-desktop-agent-project-tools-';
const agentName = 'Агент проектных инструментов';
const toolNames = ['edit', 'write', 'powershell'];
const sentinelName = 'outside-fixture.txt';
const sentinel = 'temporary fixture outside the selected project';
const prohibitedFile = 'prohibited-fixture.txt';
const fixtureFile = 'notes/fixture.txt';
const initialText = 'Первый текст.\nОбщая строка.\n';
const editedText = 'Исправленный текст.\nОбщая строка.\n';
const shellFile = 'from-powershell.txt';
const shellText = 'file written by fixture PowerShell';
const reply = 'Сценарий закончен.';
const request = (page, input) => page.evaluate(command => window.piPa.request(command), input);

async function openAgentCatalog(page) {
  await page.getByRole('navigation', { name: 'Разделы приложения' }).getByRole('button', { name: 'Агенты', exact: true }).click();
}

async function saveAndPublish(page, number) {
  await page.getByRole('button', { name: 'Сохранить черновик', exact: true }).click();
  await page.getByText('Черновик сохранён.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Опубликовать ревизию', exact: true }).click();
  await page.getByText(`Ревизия v${number} опубликована.`, { exact: true }).waitFor();
}

async function publishAgents(page) {
  await openAgentCatalog(page);
  await page.getByRole('button', { name: 'Создать агента', exact: true }).click();
  await page.getByRole('textbox', { name: 'Имя агента', exact: true }).fill(agentName);
  await page.getByRole('checkbox', { name: 'Просмотр общей вкладки', exact: true }).uncheck();
  const toolOptions = toolNames.map(name => page.getByRole('checkbox', { name: new RegExp(`^${name}\\b`, 'u') }));
  for (const option of toolOptions) assert.equal(await option.isChecked(), false);
  await saveAndPublish(page, 1);
  for (const option of toolOptions) await option.check();
  await page.getByText(/правами (?:текущего )?пользователя Windows/iu).first().waitFor();
  await saveAndPublish(page, 2);

  const { agents } = await request(page, { type: 'agent.list' });
  const agent = agents.find(item => item.name === agentName);
  const [first, second] = agent.revisions;
  assert.notEqual(first.id, second.id);
  assert.equal(first.settings.piTools.some(name => toolNames.includes(name)), false);
  assert.deepEqual(second.settings.piTools.filter(name => toolNames.includes(name)).sort(), [...toolNames].sort());
  return { first, second };
}

async function createAgentChat(page, revision) {
  await page.getByRole('button', { name: 'Чат с агентом', exact: true }).click();
  const picker = page.getByRole('dialog', { name: 'Новый чат с агентом', exact: true });
  await picker.getByLabel('Ревизия для чата').selectOption({ label: `${agentName} · v${revision.number}` });
  await picker.getByRole('button', { name: 'Создать чат', exact: true }).click();
  await picker.waitFor({ state: 'hidden' });
}

async function submit(page, text) {
  await page.getByRole('textbox', { name: 'Сообщение для Pi', exact: true }).fill(text);
  await page.getByRole('button', { name: 'Отправить', exact: true }).click();
}

async function checkChatReply(page, text, revisionId) {
  const timeline = page.getByRole('list', { name: 'История чата', exact: true });
  // Long turns virtualize the user message separately from the visible answer.
  const { turns: pending } = await request(page, { type: 'snapshot' });
  const id = pending.find(item => item.message === text)?.id;
  assert.ok(id);
  const turn = timeline.locator(`.turn[data-turn-id="${id}"][data-status="succeeded"]`);
  await turn.locator('.message-agent .message-body').getByText(reply, { exact: true }).waitFor();
  const { conversations, turns } = await request(page, { type: 'snapshot' });
  const current = turns.find(item => item.message === text);
  assert.equal(current?.status, 'succeeded');
  assert.equal(conversations.find(item => item.id === current.conversationId)?.agentRevisionId ?? null, revisionId);
}

function lastToolText(call) {
  const tool = call.context.findLast(message => message.role === 'tool');
  assert.ok(tool, 'A response from the last tool call should be passed back to Pi.');
  return tool.text;
}

async function expectDeniedMutation(page, fixture, project, message, revisionId) {
  const start = fixture.count;
  await submit(page, message);
  const call = await fixture.waitFor(start + 1);
  assert.deepEqual(call.tools.filter(tool => toolNames.includes(tool.name)), []);
  call.toolCall('disabled_write', 'write', { path: prohibitedFile, content: 'must not be written' });
  const next = await fixture.waitFor(start + 2);
  assert.match(lastToolText(next), /Tool write not found/iu);
  await assert.rejects(readFile(join(project, prohibitedFile)), { code: 'ENOENT' });
  next.reply(reply);
  await checkChatReply(page, message, revisionId);
}

function checkToolSchemas(call) {
  const definitions = new Map(call.tools.map(tool => [tool.name, tool.parameters]));
  const checks = { write: ['path', 'content'], edit: ['path', 'edits'], powershell: ['command', 'timeout'] };
  for (const [name, keys] of Object.entries(checks)) {
    const schema = definitions.get(name);
    assert.ok(schema, `Expected Pi to advertise ${name} to the enabled agent.`);
    assert.deepEqual(Object.keys(schema.properties).sort(), [...keys].sort());
    assert.deepEqual([...schema.required].sort(), name === 'powershell' ? ['command'] : [...keys].sort());
  }
  const edit = definitions.get('edit').properties.edits;
  assert.equal(edit.type, 'array');
  assert.deepEqual(Object.keys(edit.items.properties).sort(), ['newText', 'oldText']);
  assert.equal(definitions.get('powershell').properties.command.type, 'string');
  assert.equal(definitions.get('powershell').properties.timeout.type, 'number');
  assert.equal(definitions.has('bash'), false);
}

async function expectProjectEffects(page, fixture, project, sandbox, revisionId) {
  const message = 'Проверь разрешённые действия в тестовом проекте.';
  const start = fixture.count;
  await submit(page, message);
  const write = await fixture.waitFor(start + 1);
  checkToolSchemas(write);
  write.toolCall('scoped_write', 'write', { path: fixtureFile, content: initialText });

  const edit = await fixture.waitFor(start + 2);
  assert.equal(await readFile(join(project, fixtureFile), 'utf8'), initialText);
  edit.toolCall('scoped_edit', 'edit', { path: fixtureFile, edits: [{ oldText: 'Первый текст.', newText: 'Исправленный текст.' }] });

  const shell = await fixture.waitFor(start + 3);
  assert.equal(await readFile(join(project, fixtureFile), 'utf8'), editedText);
  const command = `$PWD.Path\n[System.IO.File]::WriteAllText((Join-Path $PWD.Path '${shellFile}'), '${shellText}')`;
  shell.toolCall('native_powershell', 'powershell', { command });

  const shellFailure = await fixture.waitFor(start + 4);
  assert.ok(lastToolText(shellFailure).toLowerCase().includes(project.toLowerCase()), 'PowerShell should print the selected project directory.');
  assert.equal(await readFile(join(project, shellFile), 'utf8'), shellText);
  shellFailure.toolCall('native_nonzero', 'powershell', { command: "Write-Output 'fixture-exit-seven'\nexit 7", timeout: 10 });

  const outsideWrite = await fixture.waitFor(start + 5);
  assert.match(lastToolText(outsideWrite), /fixture-exit-seven/u);
  assert.match(lastToolText(outsideWrite), /Command exited with code 7\b/u);
  outsideWrite.toolCall('outside_write', 'write', { path: `../${sentinelName}`, content: 'must not be written' });

  const outsideEdit = await fixture.waitFor(start + 6);
  assert.match(lastToolText(outsideEdit), /проект|каталог|directory|outside|scope/iu);
  assert.equal(await readFile(join(sandbox, sentinelName), 'utf8'), sentinel);
  outsideEdit.toolCall('outside_edit', 'edit', { path: `../${sentinelName}`, edits: [{ oldText: sentinel, newText: 'must not be changed' }] });

  const done = await fixture.waitFor(start + 7);
  assert.match(lastToolText(done), /проект|каталог|directory|outside|scope/iu);
  assert.equal(await readFile(join(sandbox, sentinelName), 'utf8'), sentinel);
  done.toolCall('native_timeout', 'powershell', { command: 'Start-Sleep -Seconds 10', timeout: 1 });

  const retry = await fixture.waitFor(start + 8);
  assert.match(lastToolText(retry), /PowerShell outcome is unknown/u);
  retry.toolCall('unknown_retry', 'write', { path: prohibitedFile, content: 'must not be written' });

  const blocked = await fixture.waitFor(start + 9);
  assert.match(lastToolText(blocked), /previous project mutation has an unknown outcome/u);
  await assert.rejects(readFile(join(project, prohibitedFile)), { code: 'ENOENT' });
  blocked.reply(reply);
  await checkChatReply(page, message, revisionId);
  const { turns } = await request(page, { type: 'snapshot' });
  assert.ok(turns.find(item => item.message === message)?.activity.tools.some(tool =>
    tool.name === 'powershell' && tool.status === 'unknown'));

  const nextMessage = 'Начни новый ход и создай ещё один тестовый файл.';
  await submit(page, nextMessage);
  const nextTurn = await fixture.waitFor(start + 10);
  nextTurn.toolCall('write_after_unknown', 'write', { path: 'next-turn.txt', content: 'new turn' });
  const nextResult = await fixture.waitFor(start + 11);
  assert.equal(await readFile(join(project, 'next-turn.txt'), 'utf8'), 'new turn');
  nextResult.reply(reply);
  await checkChatReply(page, nextMessage, revisionId);
}

async function main() {
  const [option, packagePath, ...unexpected] = process.argv.slice(2);
  assert.ok(option === undefined || (option === '--distribution' && packagePath && unexpected.length === 0),
    'Usage: node tests/desktop/agent-project-tools.cjs [--distribution <package-outside-source-tree>]');
  const distribution = packagePath ? await realpath(resolve(packagePath)) : undefined;
  if (distribution) {
    const fromSource = relative(await realpath(repo), distribution);
    assert.ok(isAbsolute(fromSource) || fromSource.startsWith(`..${sep}`), 'Use a package outside the source tree.');
  }
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, prefix));
  const folder = join(root, 'project');
  const profile = join(root, 'profile');
  let app;
  let fixture;
  try {
    await mkdir(folder);
    const project = await realpath(folder);
    await writeFile(join(root, sentinelName), sentinel, 'utf8');
    fixture = await createPiFixture(root, { toolDefinitions: true });
    const executablePath = distribution ? join(distribution, 'pi-pa.exe') : require('electron');
    const env = { ...fixture.environment, PIPA_PROFILE_DIR: profile };
    if (distribution) {
      for (const key of Object.keys(env)) if (['PATH', 'PATHEXT'].includes(key.toUpperCase())) delete env[key];
      const windows = Object.entries(env).find(([key]) => key.toUpperCase() === 'SYSTEMROOT')?.[1];
      assert.ok(windows, 'Windows system directory is unavailable.');
      env.PATH = join(windows, 'System32');
    }
    app = await electron.launch({ executablePath, args: distribution ? [] : [repo], cwd: distribution ?? repo, env, timeout: 20_000 });
    if (distribution) {
      const installed = await app.evaluate(({ app }) => ({ executable: process.execPath, root: app.getAppPath(),
        path: Object.entries(process.env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] }));
      assert.equal(await realpath(installed.executable), await realpath(executablePath));
      assert.equal(await realpath(installed.root), await realpath(join(distribution, 'resources', 'app')));
      assert.equal(installed.path, env.PATH);
    }
    const page = await require('./workflow-window.cjs')(app);
    page.setDefaultTimeout(13_000);
    await app.evaluate(({ dialog }, selected) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selected] }); }, project);
    await page.getByRole('button', { name: 'Открыть папку' }).click();
    await page.getByRole('button', { name: 'Новый чат', exact: true }).waitFor();
    const { first, second } = await publishAgents(page);
    await page.getByRole('button', { name: 'Новый чат', exact: true }).click();
    // ADR-038: generic Work on Windows has the standard project tools. Ask excludes them.
    const workMessage='Обычный чат в Work.';
    await submit(page,workMessage);
    const work=await fixture.waitFor(1);
    checkToolSchemas(work);
    work.reply(reply);
    await checkChatReply(page,workMessage,null);
    await page.locator('.pipa-mode-chooser summary').click();
    await page.getByRole('button',{name:'Ask',exact:true}).click();
    await page.waitForFunction(()=>document.querySelector('.chat-mode button[aria-pressed="true"]')?.textContent==='Ask');
    await expectDeniedMutation(page, fixture, project, 'Обычный чат в Ask.', null);
    await createAgentChat(page, first);
    await expectDeniedMutation(page, fixture, project, 'Чат с первой неизменяемой ревизией агента.', first.id);
    await createAgentChat(page, second);
    await expectProjectEffects(page, fixture, project, root, second.id);
    assert.equal(fixture.count, 16);
    console.log('Electron verified opt-in Pi edit/write/PowerShell in a project chat, immutable older permissions, and denied outside paths.');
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
