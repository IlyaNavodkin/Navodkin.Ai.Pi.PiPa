const assert = require('node:assert/strict');
const { mkdir, mkdtemp, readFile, realpath, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, isAbsolute, join, relative, resolve, sep } = require('node:path');
const { _electron: electron } = require('playwright-core');
const { createPiFixture } = require('../../spikes/pi/r04.cjs');

const repo = resolve(__dirname, '../..');
const prefix = 'pi-pa-desktop-agent-skills-';
const agentName = 'Агент с закреплённым скиллом';
const selected = 'approved-fixture-review';
const personal = 'unselected-fixture-personal';
const projectSkill = 'unselected-fixture-project';
const v1 = { name: selected, description: 'Проверить ясность заметки.', body: 'Прочитайте заметку.\n\nНазовите одно ясное предложение.' };
const v2 = { name: selected, description: 'Проверить тон обновлённой заметки.', body: 'Прочитайте обновлённую заметку.\n\nНазовите одну доброжелательную формулировку.' };
const alternatives = [
  { name: personal, description: 'Личный скилл вне выбранной ревизии.', body: 'Личная контрольная фраза.' },
  { name: projectSkill, description: 'Проектный скилл вне выбранной ревизии.', body: 'Проектная контрольная фраза.' },
];
const args = 'заметка  «Журнал 42»\nСохраните эту строку аргументов.';
const manual = `/skill:${selected} ${args}`;
const resumedArgs = 'восстановленная  «Заметка 43»';
const manualAfterRestart = `/skill:${selected} ${resumedArgs}`;
const reply = 'Заметка прочитана.';
const request = (page, input) => page.evaluate(command => window.piPa.request(command), input);
const skillRegion = page => page.getByRole('region', { name: 'Скиллы', exact: true });
const escapeXml = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;').replaceAll("'", '&apos;');

function skillFile(skill) {
  return `---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n${skill.body}\n`;
}

async function writeSkill(root, skill) {
  const dir = join(root, skill.name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'SKILL.md'), skillFile(skill), 'utf8');
}

async function openAgentCatalog(page) {
  await page.getByRole('navigation', { name: 'Разделы приложения' }).getByRole('button', { name: 'Агенты', exact: true }).click();
  await page.getByRole('heading', { name: 'Агенты', exact: true }).waitFor();
}

async function showAgent(page) {
  await openAgentCatalog(page);
  await page.getByRole('navigation', { name: 'Глобальные агенты', exact: true }).getByRole('button').filter({ hasText: agentName }).click();
}

async function publishRevision(page, number) {
  await page.getByRole('button', { name: 'Сохранить черновик', exact: true }).click();
  await page.getByText('Черновик сохранён.', { exact: true }).waitFor();
  if(number===2)await page.locator('#agent-start-hint').filter({hasText:/опубликуйте черновик/}).waitFor();
  await page.getByRole('button', { name: 'Опубликовать ревизию', exact: true }).click();
  await page.getByText(`Ревизия v${number} опубликована.`, { exact: true }).waitFor();
  const { agents } = await request(page, { type: 'agent.list' });
  const revision = agents.find(agent => agent.name === agentName).revisions.find(item => item.number === number);
  assert.equal(revision.settings.skillSnapshotIds.length, 1);
  return revision;
}

async function previewSkill(page, skill) {
  const name = `Предпросмотр скилла «${skill.name}»`;
  await skillRegion(page).getByRole('button', { name, exact: true }).click();
  const dialog = page.getByRole('dialog', { name, exact: true });
  const content = dialog.locator('pre').filter({ hasText: skill.body.split('\n')[0] });
  assert.equal(await content.textContent(), skillFile(skill));
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
}

async function publishFirst(page, projectId) {
  await openAgentCatalog(page);
  await page.getByRole('button', { name: 'Создать агента', exact: true }).click();
  await page.getByRole('textbox', { name: 'Имя агента', exact: true }).fill(agentName);
  const catalog = skillRegion(page);
  for (const name of [selected, personal, projectSkill]) {
    assert.equal(await catalog.getByRole('checkbox', { name, exact: true }).isChecked(), false);
  }
  const { candidates } = await request(page, { type: 'skill.list', projectId });
  const personalSource = candidates.find(item => item.name === personal);
  const projectSource = candidates.find(item => item.name === projectSkill);
  const chosenSource = candidates.find(item => item.name === selected);
  assert.equal(personalSource.source, 'pi-user');
  assert.equal(projectSource.source, 'project-pi');
  assert.equal(projectSource.projectId, projectId);
  await previewSkill(page, v1);
  await catalog.getByRole('checkbox', { name: selected, exact: true }).check();
  return { revision: await publishRevision(page, 1), candidateId: chosenSource.id };
}

async function publishUpdated(page, sourceRoot, previousCandidate, projectId) {
  await showAgent(page);
  await writeSkill(sourceRoot, v2);
  const catalog = skillRegion(page);
  await catalog.getByRole('button', { name: 'Обновить скиллы', exact: true }).click();
  await catalog.getByText(v2.description, { exact: true }).waitFor();
  const stale = catalog.locator(`[data-skill-candidate-id="${previousCandidate}"][data-skill-unavailable]`);
  await stale.getByRole('checkbox').click();
  await stale.waitFor({ state: 'detached' });
  await previewSkill(page, v2);
  const { candidates } = await request(page, { type: 'skill.list', projectId });
  assert.notEqual(candidates.find(item => item.name === selected).id, previousCandidate);
  await catalog.getByRole('checkbox', { name: selected, exact: true }).check();
  return publishRevision(page, 2);
}

async function openAgentChat(page, revision) {
  await page.getByRole('button', { name: 'Чат с агентом', exact: true }).click();
  const picker = page.getByRole('dialog', { name: 'Новый чат с агентом', exact: true });
  await picker.getByLabel('Ревизия для чата').selectOption({ label: `${agentName} · v${revision.number}` });
  await picker.getByRole('button', { name: 'Создать чат', exact: true }).click();
  await page.locator('[aria-label="Ревизия агента чата"]').getByText(`${agentName} · v${revision.number}`, { exact: true }).waitFor();
  const { conversations } = await request(page, { type: 'snapshot' });
  const chat = conversations.find(item => item.agentRevisionId === revision.id);
  assert.ok(chat);
  return chat;
}

async function submit(page, text) {
  await page.getByRole('textbox', { name: 'Сообщение для Pi', exact: true }).fill(text);
  await page.getByRole('button', { name: 'Отправить', exact: true }).click();
}

function historyTurn(page, text) {
  const prompt = page.getByText(text, { exact: true }).and(page.locator('.message-user .message-body'));
  return page.getByRole('list', { name: 'История чата', exact: true }).locator('.turn[data-status="succeeded"]').filter({ has: prompt });
}

function snapshotFile(profile, revision) {
  const [id] = revision.settings.skillSnapshotIds;
  assert.match(id, /^[a-f0-9]{64}$/u);
  return join(profile, 'skill-snapshots', id, selected, 'SKILL.md');
}

async function checkedTurn(page, fixture, text, skill, location, commandArgs) {
  const next = fixture.count + 1;
  await submit(page, text);
  const call = await fixture.waitFor(next);
  const system = call.context.filter(message => message.role === 'system').map(message => message.text).join('\n');
  const list = system.match(/<available_skills>([\s\S]*?)<\/available_skills>/u)?.[1];
  assert.ok(list, 'The pinned Pi system prompt must advertise its available skills.');
  assert.deepEqual([...list.matchAll(/<name>([^<]+)<\/name>/gu)].map(match => match[1]), [selected]);
  assert.ok(list.includes(`<description>${escapeXml(skill.description)}</description>`));
  assert.ok(list.includes(`<location>${escapeXml(location)}</location>`));
  for (const other of alternatives) {
    assert.ok(call.context.every(message => !message.text.includes(other.name) && !message.text.includes(other.body)));
  }
  const names = call.tools.map(tool => tool.name);
  assert.ok(names.includes('read'));
  assert.equal(names.some(name => ['bash', 'powershell', 'edit', 'write'].includes(name)), false);
  const expected = commandArgs === undefined ? text : `<skill name="${selected}" location="${location}">\n` +
    `References are relative to ${dirname(location)}.\n\n${skill.body}\n</skill>\n\n${commandArgs}`;
  assert.equal(call.users.at(-1), expected);
  assert.equal(await readFile(location, 'utf8'), skillFile(skill));
  call.reply(reply);
  await historyTurn(page, text).getByText(reply, { exact: true }).waitFor();
}

async function rejectedTurn(page, fixture, chat, input, message) {
  const start = fixture.count;
  await submit(page, input);
  await page.getByRole('alert').filter({ hasText: message }).waitFor();
  assert.equal(fixture.count, start);
  const { turns } = await request(page, { type: 'snapshot' });
  assert.equal(turns.some(turn => turn.conversationId === chat.id && turn.message === input), false);
}

async function selectChat(page, chat) {
  // The first user message replaces the temporary title assigned at creation.
  const {conversations}=await request(page,{type:'snapshot',view:'shell'});
  const current=conversations.find(item=>item.id===chat.id);
  assert.equal(current?.agentRevisionId,chat.agentRevisionId);
  await page.getByRole('button', { name: current.title, exact: true }).click();
  await page.getByRole('heading', { name: current.title, exact: true }).waitFor();
}

async function revokeFirst(page, projectId, first, next) {
  await showAgent(page);
  const firstDetails = page.locator('.agent-revisions details').filter({
    has: page.locator('summary .agent-revision-number').filter({ hasText: /^v1$/u }),
  });
  if (!await firstDetails.evaluate(element => element.open)) await firstDetails.locator('summary').first().click();
  const [firstId] = first.settings.skillSnapshotIds;
  const [nextId] = next.settings.skillSnapshotIds;
  const row = firstDetails.locator(`[data-skill-snapshot-id="${firstId}"]`);
  const name = `Отозвать скилл «${selected}»`;
  await row.getByRole('button', { name, exact: true }).click();
  const dialog = page.getByRole('dialog', { name, exact: true });
  await dialog.getByRole('button', { name: 'Подтвердить отзыв', exact: true }).click();
  await row.getByText('Отозван', { exact: true }).waitFor();
  const { snapshots } = await request(page, { type: 'skill.list', projectId, snapshotIds: [firstId, nextId] });
  assert.equal(snapshots.find(item => item.id === firstId)?.status, 'disabled');
  assert.equal(snapshots.find(item => item.id === nextId)?.status, 'enabled');
}

async function main() {
  const [option, packagePath, ...unexpected] = process.argv.slice(2);
  assert.ok(option === undefined || (option === '--distribution' && packagePath && unexpected.length === 0),
    'Usage: node tests/desktop/agent-skills.cjs [--distribution <package-outside-source-tree>]');
  const distribution = packagePath ? await realpath(resolve(packagePath)) : undefined;
  if (distribution) {
    const fromSource = relative(await realpath(repo), distribution);
    assert.ok(isAbsolute(fromSource) || fromSource.startsWith(`..${sep}`), 'Use a package outside the source tree.');
  }
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, prefix));
  const project = join(root, 'project');
  const profile = join(root, 'profile');
  const userProfile = join(root, 'windows-user');
  let app;
  let fixture;
  async function launch() {
    const executablePath = distribution ? join(distribution, 'pi-pa.exe') : require('electron');
    const env = { ...fixture.environment, PIPA_PROFILE_DIR: profile };
    for (const key of Object.keys(env)) if (key.toUpperCase() === 'USERPROFILE') delete env[key];
    env.USERPROFILE = userProfile;
    if (distribution) {
      for (const key of Object.keys(env)) if (['PATH', 'PATHEXT'].includes(key.toUpperCase())) delete env[key];
      const windows = Object.entries(env).find(([key]) => key.toUpperCase() === 'SYSTEMROOT')?.[1];
      assert.ok(windows, 'Windows system directory is unavailable.');
      env.PATH = join(windows, 'System32');
    }
    app = await electron.launch({ executablePath, args: distribution ? [] : [repo], cwd: distribution ?? repo, env, timeout: 20_000 });
    if (distribution) {
      const installed = await app.evaluate(({ app }) => ({ executable: process.execPath, root: app.getAppPath() }));
      assert.equal(await realpath(installed.executable), await realpath(executablePath));
      assert.equal(await realpath(installed.root), await realpath(join(distribution, 'resources', 'app')));
    }
    const page = await app.firstWindow();
    page.setDefaultTimeout(13_000);
    return page;
  }
  try {
    await mkdir(project);
    await mkdir(userProfile);
    fixture = await createPiFixture(root, { toolDefinitions: true });
    const personalRoot = join(fixture.environment.PI_CODING_AGENT_DIR, 'skills');
    await writeSkill(personalRoot, v1);
    await writeSkill(personalRoot, alternatives[0]);
    await writeSkill(join(project, '.pi', 'skills'), alternatives[1]);
    let page = await launch();
    await app.evaluate(({ dialog }, folder) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] }); }, project);
    await page.getByRole('button', { name: 'Открыть папку' }).click();
    await page.getByRole('button', { name: 'Новый чат', exact: true }).waitFor();
    const { projects: [registered] } = await request(page, { type: 'snapshot' });
    const first = await publishFirst(page, registered.id);
    const firstFile = snapshotFile(profile, first.revision);
    const oldChat = await openAgentChat(page, first.revision);
    await checkedTurn(page, fixture, 'Что умеет выбранный скилл?', v1, firstFile);
    await checkedTurn(page, fixture, manual, v1, firstFile, args);
    for (const name of [personal, projectSkill]) {
      await rejectedTurn(page, fixture, oldChat, `/skill:${name} проверка`, new RegExp(`${name}.*не выбран в ревизии`, 'iu'));
    }

    const next = await publishUpdated(page, personalRoot, first.candidateId, registered.id);
    const nextFile = snapshotFile(profile, next);
    assert.notEqual(nextFile, firstFile);
    await app.close();
    app = undefined;
    page = await launch();
    await selectChat(page, oldChat);
    await historyTurn(page, manual).getByText(reply, { exact: true }).waitFor();
    await checkedTurn(page, fixture, manualAfterRestart, v1, firstFile, resumedArgs);
    const newChat = await openAgentChat(page, next);
    await checkedTurn(page, fixture, manual, v2, nextFile, args);
    await revokeFirst(page, registered.id, first.revision, next);
    await selectChat(page, oldChat);
    await rejectedTurn(page, fixture, oldChat, `/skill:${selected} после отзыва`, /снимок скилла недоступен/iu);
    await historyTurn(page, manualAfterRestart).getByText(reply, { exact: true }).waitFor();
    await selectChat(page, newChat);
    const afterRevoke = 'новая ревизия после отзыва старого снимка';
    await checkedTurn(page, fixture, `/skill:${selected} ${afterRevoke}`, v2, nextFile, afterRevoke);
    assert.equal(fixture.count, 5);
    console.log('Electron verified selected-skill isolation, exact slash-command arguments, immutable snapshots after restart, and revision-scoped revocation.');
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
