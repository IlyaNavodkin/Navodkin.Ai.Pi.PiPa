const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdir, mkdtemp, realpath, rm } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { _electron: electron } = require('playwright-core');
const { createPiFixture } = require('../../spikes/pi/r04.cjs');

const repo = resolve(__dirname, '../..');
const prefix = 'pi-pa-desktop-mcp-';
const agentName = 'Агент локального MCP';
const readTool = 'read_status';
const mutator = 'change_status';
const resultText = 'PIPA_LOCAL_MCP_READ_RESULT';
const unknownText = 'MCP не подтвердил исход вызова.';
const rejectedText = 'Вызов инструмента MCP отклонён.';
const args = { key: 'PIPA_MCP_EXACT_ARGUMENT' };
const schema = { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false };

async function localMcp() {
  const calls = [];
  let listCount = 0;
  let changed = false;
  let loseNext = false;
  const readAnnotations = { readOnlyHint: true, openWorldHint: false };
  const server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const frame = JSON.parse(text);
    const reply = result => response.writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result }));
    switch (frame.method) {
      case 'initialize':
        return reply({ protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'pipa-electron-mcp-fixture', version: '1' } });
      case 'notifications/initialized': return response.writeHead(202).end();
      case 'tools/list':
        listCount++;
        return reply({ tools: [
          { name: readTool, description: 'Read an offline fixture status.', annotations: readAnnotations,
            inputSchema: changed ? { ...schema, additionalProperties: true } : schema },
          { name: mutator, description: 'Change an offline fixture status.', annotations: { ...readAnnotations, destructiveHint: true }, inputSchema: schema },
        ] });
      case 'tools/call':
        calls.push(frame.params);
        if (loseNext) { loseNext = false; request.socket.destroy(); return; }
        return reply({ content: [{ type: 'text', text: resultText }], isError: false });
      default: return response.writeHead(405).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    endpoint: `http://127.0.0.1:${server.address().port}/mcp`, calls,
    get listCount() { return listCount; },
    changeSchema(value) { changed = value; },
    dropNextReply() { loseNext = true; },
    async close() {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

function request(page, command) {
  return page.evaluate(input => window.piPa.request(input), command);
}

function navigation(page, name) {
  return page.getByRole('navigation', { name: 'Разделы приложения' }).getByRole('button', { name, exact: true });
}

async function selectChat(page, title) {
  await page.getByRole('button', { name: title, exact: true }).click();
  await page.getByRole('heading', { name: title, exact: true }).waitFor();
}

async function createAgentChat(page, endpoint) {
  await navigation(page, 'Агенты').click();
  await page.getByRole('button', { name: 'Создать агента', exact: true }).click();
  await page.getByRole('textbox', { name: 'Имя агента', exact: true }).fill(agentName);
  const catalog = page.getByRole('region', { name: 'Каталог инструментов MCP', exact: true });
  await catalog.getByRole('textbox', { name: 'Адрес сервера MCP', exact: true }).fill(endpoint);
  await catalog.getByRole('button', { name: 'Найти инструменты MCP', exact: true }).click();
  const discovered = catalog.getByRole('combobox', { name: 'Найденный инструмент MCP', exact: true });
  const allow = catalog.getByRole('button', { name: 'Разрешить инструмент MCP', exact: true });
  await discovered.selectOption(mutator);
  await catalog.getByText('Этот инструмент не соответствует условиям подключения.', { exact: true }).waitFor();
  assert.equal(await allow.count(), 0);
  await discovered.selectOption(readTool);
  assert.deepEqual(JSON.parse(await catalog.locator('.agent-mcp-schema').textContent()), schema);
  const confirm = catalog.getByRole('checkbox', { name: 'Подтверждаю разрешение для выбранного инструмента', exact: true });
  assert.equal(await allow.isEnabled(), false);
  await confirm.check();
  await allow.click();
  const selectTool = page.getByRole('checkbox', { name: readTool, exact: true });
  await selectTool.check();
  assert.equal(await page.getByRole('checkbox', { name: mutator, exact: true }).count(), 0);
  await page.getByRole('button', { name: 'Сохранить черновик', exact: true }).click();
  await page.getByText('Черновик сохранён.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Опубликовать ревизию', exact: true }).click();
  await page.getByText('Ревизия v1 опубликована.', { exact: true }).waitFor();
  const [{ tools }, { agents }] = await Promise.all([request(page, { type: 'mcp.list' }), request(page, { type: 'agent.list' })]);
  assert.deepEqual(tools.map(tool => [tool.name, tool.status]), [[readTool, 'enabled']]);
  const [grant] = tools;
  const [revision] = agents.find(agent => agent.name === agentName).revisions;
  assert.deepEqual(revision.settings.mcpTools, [grant.id]);
  await require('./shell-actions.cjs').startAgentChat(page);
  const dialog = page.getByRole('dialog', { name: 'Новый чат с агентом', exact: true });
  await dialog.getByLabel('Ревизия для чата').selectOption({ label: `${agentName} · v1` });
  await dialog.getByRole('button', { name: 'Создать чат', exact: true }).click();
  await page.locator('[aria-label="Ревизия агента чата"]').getByText(`${agentName} · v1`, { exact: true }).waitFor();
  const { conversations } = await request(page, { type: 'snapshot' });
  const chat = conversations.find(item => item.agentRevisionId === revision.id);
  assert.ok(chat);
  return { chat, grant, alias: `mcp_${grant.id.replaceAll('-', '')}` };
}

function historyTurn(page, input, status='succeeded') {
  const history = page.getByRole('list', { name: 'История чата', exact: true });
  const text = page.getByText(input, { exact: true }).and(page.locator('.message-user .message-body'));
  return history.locator(`.turn[data-status=${status}]`).filter({ has: text });
}

function exerciseChats(fixture) {
  let next = 1;
  return async (page, { input, callId, alias, expected, status='succeeded' }) => {
    await page.getByRole('textbox', { name: 'Сообщение для Pi', exact: true }).fill(input);
    await page.getByRole('button', { name: 'Отправить', exact: true }).click();
    const first = await fixture.waitFor(next++);
    assert.equal(first.users.at(-1), input);
    first.toolCall(callId, alias, args);
    const outcome = await fixture.waitFor(next++);
    const toolResult = outcome.context.findLast(message => message.role === 'tool');
    assert.ok(toolResult, `Missing tool message for ${input}.`);
    if (expected instanceof RegExp) assert.match(toolResult.text, expected);
    else assert.ok(toolResult.text.includes(expected), `Unexpected tool message for ${input}: ${toolResult.text}`);
    const answer = `${input}_CONFIRMED`;
    outcome.reply(answer);
    const visible = historyTurn(page, input, status);
    await visible.waitFor();
    assert.equal(await visible.locator('.message-agent .message-body').textContent(), answer);
  };
}

function recoveryRegion(page) {
  return page.getByRole('region', { name: 'Восстановление работы', exact: true });
}

async function openRecovery(page, chat) {
  await navigation(page, 'Запросы').click();
  const card = recoveryRegion(page).getByRole('listitem').filter({ hasText: 'Исход вызова MCP неизвестен' });
  await card.getByText(readTool, { exact: true }).waitFor();
  const records = await request(page, { type: 'recovery.list', projectId: chat.projectId });
  const [item] = records.items.filter(record => record.kind === 'mcp_invocation');
  assert.ok(item);
  assert.equal(item.conversationId, chat.id);
  assert.equal(item.status, 'unknown');
  assert.equal(item.toolName, readTool);
  assert.equal(records.items.filter(record => record.kind === 'mcp_invocation').length, 1);
  assert.ok(!JSON.stringify(records).includes(args.key));
  return { card, item };
}

function invocationLog(profile) {
  const db = new DatabaseSync(join(profile, 'state.sqlite'), { readOnly: true });
  try {
    return db.prepare(`SELECT id, conversation_id AS conversationId, status, tool_call_id AS callId,
      review_request_id AS reviewId FROM mcp_invocations ORDER BY rowid`).all().map(row => ({ ...row }));
  } finally { db.close(); }
}

async function closeApp(app) {
  if (!app) return;
  const child = app.process();
  const signal = AbortSignal.timeout(20_000);
  try { await Promise.race([app.close(), once(signal, 'abort').then(() => { throw new Error('Electron quit timed out.'); })]); }
  finally { if (child.exitCode === null && child.signalCode === null) child.kill(); }
}

async function main() {
  assert.equal(process.platform, 'win32');
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, prefix));
  const profile = join(root, 'profile');
  const project = join(root, 'project');
  let fixture;
  let server;
  let app;
  let failure;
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
    server = await localMcp();
    const exercise = exerciseChats(fixture);
    let page = await launch();
    await app.evaluate(({ dialog }, folder) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] }); }, project);
    await page.getByRole('button', { name: 'Открыть папку' }).click();
    await page.getByRole('button', { name: 'Новый чат', exact: true }).waitFor();
    const { chat, grant, alias } = await createAgentChat(page, server.endpoint);

    const beforeAsk = await request(page, { type: 'snapshot' });
    const askTitle = `Чат ${beforeAsk.conversations.filter(item => item.projectId === chat.projectId).length + 1}`;
    await page.getByRole('button', { name: 'Новый чат', exact: true }).click();
    await page.getByRole('heading', { name: askTitle, exact: true }).waitFor();
    const ask = (await request(page, { type: 'snapshot' })).conversations.find(item => item.title === askTitle);
    assert.equal(ask?.agentRevisionId, null);
    await exercise(page, { input: 'PIPA_MCP_ASK_MUTATOR', callId: 'mcp_unapproved_write', alias: mutator,
      expected: /Tool change_status not found/i });
    assert.deepEqual(server.calls, []);
    await selectChat(page, chat.title);

    await exercise(page, { input: 'PIPA_MCP_INITIAL', callId: 'mcp_initial_call', alias, expected: resultText });
    assert.deepEqual(server.calls, [{ name: readTool, arguments: args }]);
    server.changeSchema(true);
    const priorLists = server.listCount;
    await exercise(page, { input: 'PIPA_MCP_DRIFT', callId: 'mcp_drift_call', alias, expected: rejectedText });
    assert.equal(server.listCount, priorLists + 1);
    assert.equal(server.calls.length, 1);
    server.changeSchema(false);

    server.dropNextReply();
    await exercise(page, { input: 'PIPA_MCP_DROP', callId: 'mcp_drop_call', alias, expected: unknownText, status:'interrupted' });
    assert.equal(server.calls.length, 2);
    // The first user turn can replace the default title. Track the same chat across restart.
    const currentChat = (await request(page, { type: 'snapshot' })).conversations.find(item => item.id === chat.id);
    assert.ok(currentChat);
    const pending = await openRecovery(page, currentChat);
    const pendingRow = invocationLog(profile).find(row => row.id === pending.item.invocationId);
    assert.ok(pendingRow);
    assert.equal(pendingRow.status, 'unknown');
    assert.equal(pendingRow.callId, 'mcp_drop_call');
    assert.equal(pendingRow.reviewId, null);
    const sentToModel = fixture.count;
    await closeApp(app);
    app = undefined;
    page = await launch();
    const reopened = await openRecovery(page, currentChat);
    assert.deepEqual(reopened.item, pending.item);
    assert.equal(fixture.count, sentToModel);
    assert.equal(server.calls.length, 2);
    await reopened.card.getByRole('button', { name: 'Открыть чат', exact: true }).click();
    await page.getByRole('heading', { name: currentChat.title, exact: true }).waitFor();

    const listsAfterRestart = server.listCount;
    await assert.rejects(request(page,{type:'turn.send',conversationId:chat.id,requestId:require('node:crypto').randomUUID(),message:'PIPA_MCP_RESTART_BLOCK'}),/исход .* неизвестен/i);
    assert.equal(server.listCount, listsAfterRestart);
    assert.equal(server.calls.length, 2);
    await page.getByRole('button',{name:'Продолжить очередь',exact:true}).click();
    const review=page.getByRole('dialog',{name:'Восстановление очереди'});
    assert.equal(invocationLog(profile).find(row => row.id === pending.item.invocationId).reviewId, null);
    await review.getByLabel('Я проверил последствия прерванных действий.').check();
    await review.getByRole('button',{name:'Продолжить очередь',exact:true}).click();
    await review.waitFor({state:'hidden'});
    await navigation(page, 'Запросы').click();
    await recoveryRegion(page).getByText('Нет операций, ожидающих проверки.', { exact: true }).waitFor();
    const reviewed = invocationLog(profile).find(row => row.id === pending.item.invocationId);
    assert.equal(reviewed.status, 'unknown');
    assert.ok(reviewed.reviewId);
    assert.equal(server.calls.length, 2);

    await selectChat(page, currentChat.title);
    await exercise(page, { input: 'PIPA_MCP_AFTER_REVIEW', callId: 'mcp_explicit_new_call', alias, expected: resultText });
    assert.equal(server.calls.length, 3);
    await navigation(page, 'Агенты').click();
    const agentButton = page.getByRole('navigation', { name: 'Глобальные агенты', exact: true })
      .getByRole('button').filter({ hasText: agentName });
    await agentButton.click();
    const permission = page.getByRole('list', { name: 'Разрешения профиля MCP', exact: true }).getByRole('listitem')
      .and(page.locator(`[data-tool-id="${grant.id}"]`));
    await permission.getByRole('button', { name: 'Отозвать разрешение', exact: true }).click();
    await permission.getByRole('button', { name: 'Подтвердить отзыв', exact: true }).click();
    await permission.getByText('Разрешение отозвано', { exact: true }).waitFor();
    await selectChat(page, currentChat.title);
    await exercise(page, { input: 'PIPA_MCP_REVOKED', callId: 'mcp_revoked_live_call', alias, expected: rejectedText });
    assert.deepEqual(server.calls, Array.from({ length: 3 }, () => ({ name: readTool, arguments: args })));
    assert.deepEqual(invocationLog(profile).map(row => [row.callId, row.status]), [
      ['mcp_initial_call', 'returned'], ['mcp_drift_call', 'rejected'], ['mcp_drop_call', 'unknown'], ['mcp_explicit_new_call', 'returned'],
    ]);
    console.log('Electron MCP verified trust and pinning, schema drift, unknown persistence without replay, explicit recovery, and live revocation.');
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try { await closeApp(app); }
    finally {
      await Promise.all([fixture?.close(), server?.close()]);
      const target = await realpath(root);
      assert.equal(dirname(target), base);
      assert.ok(basename(target).startsWith(prefix));
      try { await rm(target, { force: true, recursive: true, maxRetries: 3 }); }
      catch (error) {
        if (!failure) throw error;
        console.error('Could not remove the temporary MCP profile.', error.code);
      }
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
