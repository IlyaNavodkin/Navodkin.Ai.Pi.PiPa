const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } = require('node:fs/promises');
const http = require('node:http');
const { tmpdir } = require('node:os');
const { basename, dirname, isAbsolute, join, relative, resolve, sep } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { _electron: electron } = require('playwright-core');

const repo = resolve(__dirname, '../..');
const buildRoot = process.env.PIPA_DESKTOP_TEST_DIST;
const entry = buildRoot ? resolve(buildRoot, 'apps/desktop/main/index.js') : repo;
const prefix = 'pi-pa-desktop-subagent-';
const agentName = 'Агент с субагентом';
const canaryFile = 'fixture-canary.txt';
const canary = 'PIPA_R12_TOOL_DATA_MUST_NOT_LEAK';
const parentPrompt = 'PIPA_R12_PARENT_FIRST';
const parentReply = 'PIPA_R12_PARENT_RECEIVED_CHILD_RESULT';
const childTask = 'PIPA_R12_CHILD_REVIEW\nReview the supplied text within this exact scope.';
const childReply = 'PIPA_R12_CHILD_SUMMARY';
const duplicateTask = 'PIPA_R12_EXCESS_CHILD_PER_TURN';
const cancelPrompt = 'PIPA_R12_PARENT_CANCEL';
const cancelTask = 'PIPA_R12_CHILD_CANCEL';
const cancelPartial = 'PIPA_R12_CHILD_PARTIAL_BEFORE_CANCEL';
const readOnlyError = 'Чат субагента доступен для чтения.';

function providerFixture() {
  const exchanges = [];
  const createServer = http.createServer;
  // Capture tools and connection close at the same loopback endpoint as the controlled Pi provider.
  http.createServer = listener => createServer((request, response) => {
    if (request.method === 'POST' && request.url === '/v1/chat/completions') {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', chunk => {
        if (body.length <= 1024 * 1024) body += chunk;
      });
      request.on('end', () => {
        let advertisedTools;
        try {
          const { tools = [] } = JSON.parse(body);
          if (Array.isArray(tools)) advertisedTools = tools.map(tool => tool.function?.name);
        } catch { /* The provider fixture handles invalid request bodies. */ }
        const closed = once(response, 'close').then(() => !response.writableEnded);
        exchanges.push({ tools: advertisedTools, closed });
      });
    }
    listener(request, response);
  });
  try { return { ...require('../../spikes/pi/r04.cjs'), exchanges }; }
  finally { http.createServer = createServer; }
}

function request(page, command) {
  return page.evaluate(input => window.piPa.request(input), command);
}

function snapshot(page) {
  return request(page, { type: 'snapshot' });
}

function nonSystem(call) {
  return call.context.filter(message => message.role !== 'system');
}

async function createParent(page) {
  await page.getByRole('navigation', { name: 'Разделы приложения' })
    .getByRole('button', { name: 'Агенты', exact: true }).click();
  await page.getByRole('button', { name: 'Создать агента', exact: true }).click();
  await page.getByRole('textbox', { name: 'Имя агента', exact: true }).fill(agentName);
  const browser = page.getByRole('checkbox', { name: 'Просмотр общей вкладки', exact: true });
  assert.equal(await browser.isChecked(), true);
  await browser.uncheck();
  const delegation = page.getByRole('checkbox', { name: 'Делегировать субагенту', exact: true });
  assert.equal(await delegation.isChecked(), false);
  await delegation.check();
  const limit=page.getByLabel('Максимум субагентов за ответ');
  assert.equal(await limit.inputValue(),'');
  await limit.fill('1');
  await page.getByRole('button', { name: 'Сохранить черновик', exact: true }).click();
  await page.getByText('Черновик сохранён.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Опубликовать ревизию', exact: true }).click();
  await page.getByText('Ревизия v1 опубликована.', { exact: true }).waitFor();
  await require('./shell-actions.cjs').startAgentChat(page);
  const picker = page.getByRole('dialog', { name: 'Новый чат с агентом', exact: true });
  await picker.getByLabel('Ревизия для чата').selectOption({ label: `${agentName} · v1` });
  await picker.getByRole('button', { name: 'Создать чат', exact: true }).click();
  await page.getByRole('heading', { name: 'Чат 1', exact: true }).waitFor();
  const state = await snapshot(page);
  assert.equal(state.conversations.length, 1);
  const [parent] = state.conversations;
  assert.ok(parent.agentRevisionId && !parent.managedSubagentId);
  return parent;
}

async function openChat(page, conversation) {
  const button = page.getByRole('button', { name: conversation.title, exact: true });
  await button.click();
  await button.and(page.locator('[aria-current=true]')).waitFor();
  await page.getByRole('heading', { name: conversation.title, exact: true }).waitFor();
}

async function submit(page, text) {
  await page.getByRole('textbox', { name: 'Сообщение для Pi', exact: true }).fill(text);
  await page.getByRole('button', { name: 'Отправить', exact: true }).click();
}

function row(page, message, status) {
  const user = page.getByText(message, { exact: true }).and(page.locator('.message-user .message-body'));
  return page.getByRole('list', { name: 'История чата', exact: true })
    .locator(`.turn[data-status="${status}"]`).filter({ has: user });
}

async function verifyTurn(page, message, status, text) {
  const turn = row(page, message, status);
  await turn.waitFor();
  const body = turn.locator('.message-agent .message-body');
  await body.filter({ hasText: text }).waitFor();
  assert.equal(await body.textContent(), text);
}

function findChild(state, parent, task) {
  const turn = state.turns.find(item => item.message === task);
  const child = state.conversations.find(item => item.id === turn?.conversationId);
  assert.ok(child?.managedSubagentId && turn, 'Core must publish the managed child and its own turn.');
  assert.notEqual(child.id, parent.id);
  assert.equal(child.projectId, parent.projectId);
  assert.equal(state.turns.filter(item => item.conversationId === child.id).length, 1);
  return { child, turn };
}

async function verifyChildView(page, child, task, status, reply) {
  await page.locator('.pp-child-entry').filter({ hasText:child.id.slice(0,8) }).click();
  await page.getByText('Чат субагента', { exact: true }).waitFor();
  await page.getByText('Дочерний чат доступен для чтения.', { exact: true }).waitFor();
  assert.equal(await page.getByRole('textbox', { name: 'Сообщение для Pi', exact: true }).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Остановить', exact: true }).count(), 0);
  await verifyTurn(page, task, status, reply);
}

async function transcript(profile, conversationId) {
  const directory = join(profile, 'sessions', conversationId);
  const files = (await readdir(directory)).filter(name => name.endsWith('.jsonl'));
  assert.equal(files.length, 1);
  const text = await readFile(join(directory, files[0]), 'utf8');
  const header = JSON.parse(text.slice(0, text.indexOf('\n')));
  assert.equal(header.type, 'session');
  return { header, text };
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

async function verifyCancelledConnection(exchange) {
  const timeout = AbortSignal.timeout(8_000);
  const stopped = await Promise.race([
    exchange.closed,
    once(timeout, 'abort').then(() => { throw new Error('The held child provider connection did not close.'); }),
  ]);
  assert.equal(stopped, true, 'Parent cancellation must close the held child request.');
}

async function main() {
  const [option, packagePath, ...unexpected] = process.argv.slice(2);
  assert.ok(option === undefined || (option === '--distribution' && packagePath && unexpected.length === 0),
    'Usage: node tests/desktop/subagent.cjs [--distribution <package-outside-source-tree>]');
  const distribution = packagePath ? await realpath(resolve(packagePath)) : undefined;
  if (distribution) {
    const fromSource = relative(await realpath(repo), distribution);
    assert.ok(isAbsolute(fromSource) || fromSource.startsWith('..' + sep), 'Use a package outside the source tree.');
  }
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, prefix));
  const profile = join(root, 'profile');
  const project = join(root, 'project');
  const { createPiFixture, exchanges } = providerFixture();
  let fixture;
  let app;
  async function launch() {
    const executablePath = distribution ? join(distribution, 'pi-pa.exe') : require('electron');
    const env = { ...fixture.environment, PIPA_PROFILE_DIR: profile };
    if (distribution) {
      for (const key of Object.keys(env)) {
        if (['PATH', 'PATHEXT'].includes(key.toUpperCase())) delete env[key];
      }
      const windows = Object.entries(env).find(([key]) => key.toUpperCase() === 'SYSTEMROOT')?.[1];
      assert.ok(windows, 'Windows system directory is unavailable.');
      env.PATH = join(windows, 'System32');
    }
    app = await electron.launch({
      executablePath, args: distribution ? [] : [entry], cwd: distribution ?? repo, env, timeout: 20_000,
    });
    if (distribution) {
      const installed = await app.evaluate(({ app }) => ({
        executable: process.execPath, root: app.getAppPath(),
        path: Object.entries(process.env).find(([name]) => name.toUpperCase() === 'PATH')?.[1],
      }));
      assert.equal(await realpath(installed.executable), await realpath(executablePath));
      assert.equal(await realpath(installed.root), await realpath(join(distribution, 'resources', 'app')));
      assert.equal(installed.path, env.PATH);
    }
    const page = await require('./russian-window.cjs')(app);
    page.setDefaultTimeout(12_000);
    return page;
  }

  try {
    fixture = await createPiFixture(root);
    await mkdir(project);
    await writeFile(join(project, canaryFile), canary, { flag: 'wx' });
    const page = await launch();
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, project);
    await page.getByRole('button', { name: 'Открыть папку', exact: true }).click();
    const parent = await createParent(page);
    await submit(page, parentPrompt);
    const start = await fixture.waitFor(1);
    assert.deepEqual(nonSystem(start), [{ role: 'user', text: parentPrompt }]);
    assert.deepEqual(exchanges[0].tools.toSorted(), ['read', 'subagent']);
    start.toolCall('call_r12_first', 'subagent', { task: childTask });

    const isolated = await fixture.waitFor(2);
    assert.deepEqual(nonSystem(isolated), [{ role: 'user', text: childTask }]);
    assert.deepEqual(exchanges[1].tools, []);
    assert.equal(isolated.model, start.model);
    isolated.toolCall('call_r12_denied_read', 'read', { path: canaryFile });
    const afterDenial = await fixture.waitFor(3);
    const childContext = nonSystem(afterDenial);
    assert.deepEqual(childContext.map(item => item.role), ['user', 'assistant', 'tool']);
    assert.match(childContext.at(-1).text, /not found|unknown|not available/i);
    assert.ok(afterDenial.context.every(item => !item.text.includes(canary)));
    assert.deepEqual(exchanges[2].tools, []);
    afterDenial.reply(childReply);

    const parentContinuation = await fixture.waitFor(4);
    const resumed = nonSystem(parentContinuation);
    assert.deepEqual(resumed.map(item => item.role), ['user', 'assistant', 'tool']);
    assert.deepEqual(parentContinuation.users, [parentPrompt]);
    assert.equal(resumed.at(-1).text, childReply);
    parentContinuation.toolCall('call_r12_excess', 'subagent', { task: duplicateTask });
    const afterExcess = await fixture.waitFor(5);
    assert.deepEqual(afterExcess.users, [parentPrompt]);
    assert.match(nonSystem(afterExcess).at(-1).text, /максимум субагентов за ответ/);
    afterExcess.reply(parentReply);
    await verifyTurn(page, parentPrompt, 'succeeded', parentReply);
    const first = await snapshot(page);
    parent.title=first.conversations.find(c=>c.id===parent.id).title;
    const { child } = findChild(first, parent, childTask);
    assert.equal(first.conversations.length, 2, 'A second tool call in the same turn must not create another child.');
    await verifyChildView(page, child, childTask, 'succeeded', childReply);
    await assert.rejects(request(page, { type: 'turn.send', conversationId: child.id, requestId: randomUUID(),
      message: 'A human cannot enqueue work in this child.' }), error => error.message.includes(readOnlyError));

    await openChat(page, parent);
    await submit(page, cancelPrompt);
    const cancelStart = await fixture.waitFor(6);
    assert.deepEqual(cancelStart.users, [parentPrompt, cancelPrompt]);
    cancelStart.toolCall('call_r12_cancel', 'subagent', { task: cancelTask });
    const heldChild = await fixture.waitFor(7);
    assert.deepEqual(exchanges[6].tools, []);
    assert.deepEqual(nonSystem(heldChild), [{ role: 'user', text: cancelTask }]);
    heldChild.delta(cancelPartial);
    const { child: cancelledChild, turn: heldTurn } = findChild(await snapshot(page), parent, cancelTask);
    await verifyChildView(page, cancelledChild, cancelTask, 'running', cancelPartial);
    await assert.rejects(request(page, { type: 'turn.abort', conversationId: cancelledChild.id, turnId: heldTurn.id }),
      error => error.message.includes(readOnlyError));
    await openChat(page, parent);
    await page.getByRole('button', { name: 'Остановить', exact: true }).click();
    await row(page, cancelPrompt, 'cancelled').waitFor();
    await verifyChildView(page, cancelledChild, cancelTask, 'cancelled', cancelPartial);
    await verifyCancelledConnection(exchanges[6]);
    assert.equal(fixture.count, 7);
    await closeApp(app);
    app = undefined;

    const [parentSession, childSession, cancelledSession] = await Promise.all(
      [parent, child, cancelledChild].map(chat => transcript(profile, chat.id)));
    assert.equal(new Set([parentSession, childSession, cancelledSession].map(session => session.header.id)).size, 3);
    for (const session of [parentSession, childSession, cancelledSession]) {
      assert.equal(relative(await realpath(session.header.cwd), project), '');
      assert.ok(!session.text.includes(canary));
    }
    assert.ok(childSession.text.includes(childReply) && !childSession.text.includes(parentPrompt));
    assert.ok(cancelledSession.text.includes(cancelTask) && !cancelledSession.text.includes(childTask));

    const reopened = await launch();
    await openChat(reopened, parent);
    await verifyChildView(reopened, child, childTask, 'succeeded', childReply);
    await openChat(reopened, parent);
    await verifyChildView(reopened, cancelledChild, cancelTask, 'cancelled', cancelPartial);
    await openChat(reopened, parent);
    await verifyTurn(reopened, parentPrompt, 'succeeded', parentReply);
    await row(reopened, cancelPrompt, 'cancelled').waitFor();
    const restored = await snapshot(reopened);
    assert.equal(findChild(restored, parent, childTask).child.managedSubagentId, child.managedSubagentId);
    assert.equal(findChild(restored, parent, cancelTask).child.managedSubagentId, cancelledChild.managedSubagentId);
    assert.equal(restored.conversations.length, 3);
    await delay(350);
    assert.equal(fixture.count, 7, 'Restart must not send another parent or child provider request.');
    if (process.platform === 'darwin') {
      // On macOS delegation requires an explicit grant in a published agent revision.
      const id = randomUUID();
      const draft = await request(reopened, { type: 'agent.save', id, expectedVersion: 0, settings: {
        name: 'Параллельные задачи', description: '', avatar: 'grid', avatarTone: 'dusk',
        model: 'default', thinking: 'default', instructions: '', maxSubagents: 5,
        piTools: ['read', 'grep', 'find', 'ls', 'edit', 'write', 'browser', 'subagent', 'workflow_design', 'agent_design'],
        mcpTools: [],
      } });
      const agent = await request(reopened, { type: 'agent.publish', id, expectedVersion: draft.draftVersion });
      const chat = await request(reopened, { type: 'conversation.create', projectId: parent.projectId, agentRevisionId: agent.revisions[0].id });
      await reopened.reload();
      await openChat(reopened, chat);
    } else {
      await reopened.getByRole('button',{name:'Новый чат',exact:true}).click();
      await reopened.getByRole('heading',{name:/Чат \d+$/}).waitFor();
    }
    await submit(reopened,'Реши три уравнения параллельно');
    const startThree=await fixture.waitFor(8);
    assert.ok(exchanges[7].tools.includes('subagent'));
    const tasks=['4x + 9 = 2x - 5','7x - 3 = 5x + 11','6x + 2 = 3x + 20'];
    startThree.toolCalls(tasks.map((task,i)=>({name:'subagent',id:'call_three_'+i,args:{task}})));
    const three=await Promise.all([9,10,11].map(n=>fixture.waitFor(n)));
    assert.deepEqual(three.map(c=>c.users[0]).sort(),[...tasks].sort());
    const parts=['**','Решение',':**\n\n','x','='];
    const answers=['-7','7','6'];
    const expected=answers.map(answer=>parts.join('')+answer);
    for(const part of parts){
      three.forEach(c=>c.delta(part));
      await delay(60);
    }
    three.forEach(c=>c.reply(answers[tasks.indexOf(c.users[0])]));
    const all=await fixture.waitFor(12);
    assert.deepEqual(nonSystem(all).filter(e=>e.role==='tool').map(e=>e.text).sort(),[...expected].sort());
    all.reply('Три задачи выполнены');
    await reopened.getByText('Три задачи выполнены',{exact:true}).waitFor();
    const result=await snapshot(reopened);
    assert.equal(result.conversations.filter(c=>c.managedSubagentId).length,5);
    assert.equal(await reopened.locator('.pp-child-entry').count(),3);
    for(const task of tasks){
      const turn=result.turns.find(t=>t.message===task);
      assert.equal(turn.status,'succeeded');
      assert.equal(turn.text,expected[tasks.indexOf(task)]);
      assert.equal(turn.feed?.filter(entry=>entry.kind==='text').length,1);
      assert.equal(await reopened.locator('.pp-child-entry').filter({hasText:turn.conversationId.slice(0,8)}).count(),1);
    }
    const equationTurn=result.turns.find(t=>t.message===tasks[0]);
    await reopened.locator('.pp-child-entry').filter({hasText:equationTurn.conversationId.slice(0,8)}).click();
    const equationBody=row(reopened,tasks[0],'succeeded').locator('.message-agent .message-body');
    await equationBody.locator('strong').filter({hasText:'Решение:'}).waitFor();
    assert.equal(await equationBody.count(),1);
    assert.ok((await equationBody.innerText()).includes('x=-7'));
    console.log('Electron verified three concurrent tasks and links, published delegation, tool-free child history, parent limit and cancellation, and restart without replay.');
  } finally {
    try { await closeApp(app); }
    finally {
      await fixture?.close();
      const target = await realpath(root);
      if (dirname(target) === base && basename(target).startsWith(prefix)) {
        await rm(target, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
