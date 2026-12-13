const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { mkdir, mkdtemp, realpath, rm } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { basename, dirname, isAbsolute, join, relative, resolve, sep } = require('node:path');
const { _electron: electron } = require('playwright-core');
const { createPiFixture } = require('../../spikes/pi/r04.cjs');

const repo = resolve(__dirname, '../..');
const prefix = 'pi-pa-desktop-workflow-mcp-';
const agentName = 'Агент схемы с MCP';
const workflowName = 'Чтение статуса через MCP';
const readTool = 'read_status';
const stepLabel = 'Прочитать статус';
const task = 'Получите опубликованный локальный статус через разрешённый инструмент.';
const input = 'Проверьте готовность изолированной тестовой службы.';
const question = 'Подтвердить полученный статус?';
const accepted = 'Статус подтверждён';
const rejected = 'Статус отклонён';
const toolArgs = { key: 'workflow-fixture' };
const resultText = 'Локальная служба готова. Проверка 041 завершена.';
const schema = { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false };
const request = (page, input) => page.evaluate(command => window.piPa.request(command), input);

async function localMcp() {
  const calls = [];
  let dropReply = false;
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/mcp') return response.writeHead(405).end();
    let frame;
    try {
      let body = '';
      for await (const chunk of request.setEncoding('utf8')) {
        body += chunk;
        if (body.length > 64 * 1024) return response.writeHead(413).end();
      }
      frame = JSON.parse(body);
    } catch { return response.writeHead(400).end(); }
    if (typeof frame?.method !== 'string') return response.writeHead(400).end();
    const reply = result => response.writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result }));
    switch (frame.method) {
      case 'initialize':
        return reply({ protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'workflow-mcp-fixture', version: '1' } });
      case 'notifications/initialized': return response.writeHead(202).end();
      case 'tools/list': return reply({ tools: [{ name: readTool, description: 'Read an offline fixture status.',
        annotations: { readOnlyHint: true, openWorldHint: false }, inputSchema: schema }] });
      case 'tools/call':
        calls.push(frame.params);
        if (dropReply) {
          dropReply = false;
          return response.destroy();
        }
        return reply(frame.params?.name === readTool && frame.params.arguments?.key === toolArgs.key
          ? { content: [{ type: 'text', text: resultText }], isError: false }
          : { content: [{ type: 'text', text: 'Unexpected fixture tool call.' }], isError: true });
      default: return response.writeHead(405).end();
    }
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  return {
    endpoint: `http://127.0.0.1:${server.address().port}/mcp`, calls,
    dropNextReply() { dropReply = true; },
    async close() {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

async function openSection(page, name) {
  const navigation = page.getByRole('navigation', { name: 'Разделы приложения' });
  await navigation.getByRole('button', { name, exact: true }).click();
  await page.getByRole('heading', { name, exact: true }).waitFor();
}

async function publishAgent(page, endpoint) {
  await openSection(page, 'Агенты');
  await page.getByRole('button', { name: 'Создать агента', exact: true }).click();
  await page.getByRole('textbox', { name: 'Имя агента', exact: true }).fill(agentName);
  const catalog = page.getByRole('region', { name: 'Каталог инструментов MCP', exact: true });
  await catalog.getByRole('textbox', { name: 'Адрес сервера MCP', exact: true }).fill(endpoint);
  await catalog.getByRole('button', { name: 'Найти инструменты MCP', exact: true }).click();
  await catalog.getByRole('combobox', { name: 'Найденный инструмент MCP', exact: true }).selectOption(readTool);
  assert.deepEqual(JSON.parse(await catalog.locator('.agent-mcp-schema').textContent()), schema);
  const allow = catalog.getByRole('button', { name: 'Разрешить инструмент MCP', exact: true });
  assert.equal(await allow.isEnabled(), false);
  await catalog.getByRole('checkbox', { name: 'Подтверждаю разрешение для выбранного инструмента', exact: true }).check();
  await allow.click();
  const selected = page.getByRole('checkbox', { name: readTool, exact: true });
  await selected.check();
  await publishAgentRevision(page, 1);
  await selected.uncheck();
  await publishAgentRevision(page, 2);

  const { tools: [grant] } = await request(page, { type: 'mcp.list' });
  assert.equal(grant.status, 'enabled');
  assert.equal(grant.name, readTool);
  const { agents } = await request(page, { type: 'agent.list' });
  const [first, second] = agents.find(agent => agent.name === agentName).revisions;
  assert.deepEqual(first.settings.mcpTools, [grant.id]);
  assert.deepEqual(second.settings.mcpTools, []);
  return { revision: first.id, alias: `mcp_${grant.id.replaceAll('-', '')}` };
}

async function publishAgentRevision(page, number) {
  await page.getByRole('button', { name: 'Сохранить черновик', exact: true }).click();
  await page.getByText('Черновик сохранён.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Опубликовать ревизию', exact: true }).click();
  await page.getByText(`Ревизия v${number} опубликована.`, { exact: true }).waitFor();
}

async function publishWorkflow(page, agentRevisionId) {
  const nodes = [
    { id: 'start', kind: 'start', label: 'Начало', position: { x: 0, y: 120 }, detail: '' },
    { id: 'read', kind: 'agent', label: stepLabel, position: { x: 200, y: 120 }, detail: task, agentRevisionId, resultFormat: 'text' },
    { id: 'approval', kind: 'approval', label: 'Решение человека', position: { x: 400, y: 120 }, detail: question },
    { id: 'accepted', kind: 'end', label: accepted, position: { x: 600, y: 50 }, detail: '' },
    { id: 'rejected', kind: 'end', label: rejected, position: { x: 600, y: 190 }, detail: '' },
  ];
  const edges = [
    { id: 'to_read', source: 'start', target: 'read', branch: 'next' },
    { id: 'to_approval', source: 'read', target: 'approval', branch: 'next' },
    { id: 'approve', source: 'approval', target: 'accepted', branch: 'approve' },
    { id: 'reject', source: 'approval', target: 'rejected', branch: 'reject' },
  ];
  const saved = await request(page, { type: 'workflow.save', id: randomUUID(), expectedVersion: 0, graph: { name: workflowName, nodes, edges } });
  const published = await request(page, { type: 'workflow.publish', id: saved.id, expectedVersion: saved.draftVersion });
  return published.revisions[0];
}

async function startRun(page, workflow) {
  await openSection(page, 'Запуски');
  await page.getByRole('button', { name: 'Новый запуск', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Новый запуск workflow' });
  await require('./choose-field.cjs')(dialog.getByRole('combobox', { name: 'Ревизия схемы', exact: true }), workflow.id);
  await dialog.getByRole('textbox', { name: 'Входные данные запуска', exact: true }).fill(input);
  await dialog.getByRole('button', { name: 'Запустить схему', exact: true }).click();
}

async function exerciseRun(page, fixture, mcp, projectId, workflow, agent) {
  await startRun(page, workflow);
  const first = await fixture.waitFor(1);
  assert.ok(first.users[0].includes(task));
  assert.ok(first.users[0].includes(input));
  const definitions = first.tools.filter(tool => tool.name.startsWith('mcp_'));
  assert.deepEqual(definitions.map(tool => tool.name), [agent.alias]);
  assert.deepEqual(definitions[0].parameters.properties, schema.properties);
  first.toolCall('serial_workflow_read', agent.alias, toolArgs);
  const followup = await fixture.waitFor(2);
  const output = followup.context.findLast(message => message.role === 'tool')?.text;
  assert.equal(output, resultText);
  assert.deepEqual(mcp.calls, [{ name: readTool, arguments: toolArgs }]);
  assert.deepEqual(await request(page, { type: 'workflow.approval.list', projectId }), { approvals: [] });
  followup.reply(output);

  const detail = page.getByRole('region', { name: 'Ход выполнения', exact: true });
  const stepView = detail.locator('.workflow-steps > li').filter({ has: page.getByText(stepLabel, { exact: true }) });
  await stepView.getByText(resultText, { exact: true }).waitFor();
  await detail.getByRole('button', { name: 'Открыть запросы', exact: true }).click();
  const card = page.getByRole('article').filter({ has: page.getByRole('heading', { name: question, exact: true }) });
  await card.getByText('Данные для решения', { exact: true }).click();
  assert.equal(await card.locator('pre').textContent(), resultText);

  const { runs: [summary] } = await request(page, { type: 'workflow.run.list', projectId });
  const pending = await request(page, { type: 'workflow.run.get', runId: summary.id });
  assert.equal(pending.revisionId, workflow.id);
  assert.equal(pending.status, 'waiting_approval');
  const step = pending.activations.find(item => item.nodeId === 'read');
  assert.equal(step.status, 'succeeded');
  assert.equal(step.text, resultText);
  assert.equal(pending.approvals.length, 1);
  assert.deepEqual(pending.approvals[0].evidence, { kind: 'agent_text', text: resultText, turnId: step.turnId });
  const { conversations } = await request(page, { type: 'snapshot' });
  const conversation = conversations.find(item => item.id === step.conversationId);
  assert.equal(conversation.agentRevisionId, agent.revision);
  assert.equal(conversation.managedWorkflowRunId, pending.id);

  await card.getByRole('button', { name: 'Одобрить', exact: true }).click();
  await page.getByText('Нет ожидающих решений.', { exact: true }).waitFor();
  await openSection(page, 'Запуски');
  await detail.getByText(accepted, { exact: true }).waitFor();
  const completed = await request(page, { type: 'workflow.run.get', runId: pending.id });
  assert.equal(completed.status, 'succeeded');
  assert.equal(completed.approvals[0].status, 'approved');
  assert.equal(mcp.calls.length, 1);
  assert.equal(fixture.count, 2);
}

async function exerciseLostReply(page, fixture, mcp, projectId, workflow, agent) {
  mcp.dropNextReply();
  await startRun(page, workflow);
  const first = await fixture.waitFor(3);
  first.toolCall('serial_workflow_lost_reply', agent.alias, toolArgs);
  const followup = await fixture.waitFor(4);
  assert.match(followup.context.findLast(message => message.role === 'tool')?.text ?? '', /MCP не подтвердил исход вызова/u);
  followup.reply('Pi сообщает об успехе после потери ответа.');

  const detail = page.getByRole('region', { name: 'Ход выполнения', exact: true });
  await detail.getByText('Исход неизвестен', { exact: true }).first().waitFor();
  const { runs } = await request(page, { type: 'workflow.run.list', projectId });
  const interrupted = runs.find(run => run.status === 'interrupted');
  assert.ok(interrupted);
  const run = await request(page, { type: 'workflow.run.get', runId: interrupted.id });
  assert.deepEqual(run.approvals, []);
  assert.deepEqual(run.activations.map(step => [step.nodeId, step.status]), [['start', 'succeeded'], ['read', 'interrupted']]);
  const { items } = await request(page, { type: 'recovery.list', projectId });
  assert.ok(items.some(item => item.kind === 'mcp_invocation' && item.turnId === run.activations[1].turnId));
  assert.equal(mcp.calls.length, 2);
  assert.equal(fixture.count, 4);
}

async function main() {
  const [option, packagePath, ...extra] = process.argv.slice(2);
  assert.ok(!option || (option === '--distribution' && packagePath && extra.length === 0));
  const distribution = packagePath && await realpath(resolve(packagePath));
  if (distribution) {
    const fromSource = relative(await realpath(repo), distribution);
    assert.ok(isAbsolute(fromSource) || fromSource.startsWith('..' + sep));
  }
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, prefix));
  const profile = join(root, 'profile');
  const project = join(root, 'project');
  let app;
  let fixture;
  let mcp;
  try {
    await mkdir(project);
    fixture = await createPiFixture(root, { toolDefinitions: true });
    mcp = await localMcp();
    const executablePath = distribution ? join(distribution, 'pi-pa.exe') : require('electron');
    app = await electron.launch({ executablePath, args: distribution ? [] : [repo], cwd: distribution ?? repo,
      env: { ...fixture.environment, PIPA_PROFILE_DIR: profile }, timeout: 20_000 });
    if (distribution) {
      const installed = await app.evaluate(({ app }) => ({ executable: process.execPath, root: app.getAppPath() }));
      assert.equal(await realpath(installed.executable), await realpath(executablePath));
      assert.equal(await realpath(installed.root), await realpath(join(distribution, 'resources', 'app')));
    }
    const page = await require('./workflow-window.cjs')(app);
    page.setDefaultTimeout(13_000);
    await app.evaluate(({ dialog }, folder) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] }); }, project);
    await page.getByRole('button', { name: 'Открыть папку' }).click();
    await page.getByRole('button', { name: 'Новый чат', exact: true }).waitFor();
    const { projects: [registered] } = await request(page, { type: 'snapshot' });
    const agent = await publishAgent(page, mcp.endpoint);
    const workflow = await publishWorkflow(page, agent.revision);
    await exerciseRun(page, fixture, mcp, registered.id, workflow, agent);
    await exerciseLostReply(page, fixture, mcp, registered.id, workflow, agent);
    console.log('Electron verified pinned read-only MCP, exact approval evidence, and no workflow progression after a lost reply.');
  } finally {
    try { await app?.close(); }
    finally {
      await mcp?.close();
      await fixture?.close();
      const actual = await realpath(root);
      if (relative(base, dirname(actual)) === '' && basename(actual).startsWith(prefix)) {
        await rm(actual, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
