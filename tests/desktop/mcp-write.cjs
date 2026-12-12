const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdir, mkdtemp, realpath, rm } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { basename, dirname, isAbsolute, join, relative, resolve, sep } = require('node:path');
const { _electron: electron } = require('playwright-core');
const { createPiFixture } = require('../../spikes/pi/r04.cjs');

const repo = resolve(__dirname, '../..');
const prefix = 'pi-pa-desktop-mcp-write-';
const agentName = 'Агент записи MCP';
const primary = 'write_status';
const sibling = 'write_note';
const initialValue = 'начальный статус';
const writtenValue = 'новый статус · один раз';
const writeReply = `Сохранено значение: ${writtenValue}`;
const schema = { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false };
const request = (page, input) => page.evaluate(command => window.piPa.request(command), input);
const alias = grant => `mcp_${grant.id.replaceAll('-', '')}`;

async function localMcp() {
  const calls = [];
  const values = { [primary]: initialValue, [sibling]: initialValue };
  const annotations = { readOnlyHint: false, openWorldHint: false, destructiveHint: false };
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
        return reply({ protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'write-grant-fixture', version: '1' } });
      case 'notifications/initialized': return response.writeHead(202).end();
      case 'tools/list': return reply({ tools: [primary, sibling].map(name => ({ name,
        description: 'Set an in-memory value on the isolated test server.', annotations, inputSchema: schema })) });
      case 'tools/call': {
        calls.push(frame.params);
        const name = frame.params?.name;
        const value = frame.params?.arguments?.value;
        if ((name !== primary && name !== sibling) || typeof value !== 'string' || value.length > 300) {
          return reply({ content: [{ type: 'text', text: 'Invalid fixture write.' }], isError: true });
        }
        values[name] = value;
        return reply({ content: [{ type: 'text', text: `Сохранено значение: ${value}` }], isError: false });
      }
      default: return response.writeHead(405).end();
    }
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  return {
    endpoint: `http://127.0.0.1:${server.address().port}/mcp`, calls, values,
    async close() {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

async function openAgentCatalog(page) {
  await page.getByRole('navigation', { name: 'Разделы приложения' }).getByRole('button', { name: 'Агенты', exact: true }).click();
  await page.getByRole('heading', { name: 'Агенты', exact: true }).waitFor();
}

async function publishRevision(page, number) {
  await page.getByRole('button', { name: 'Сохранить черновик', exact: true }).click();
  await page.getByText('Черновик сохранён.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Опубликовать ревизию', exact: true }).click();
  await page.getByText(`Ревизия v${number} опубликована.`, { exact: true }).waitFor();
}

const selection = (page, toolName) => page.getByRole('checkbox', { name: `${toolName} · Запись`, exact: true });

async function grantWrite(page, catalog, name) {
  await catalog.getByRole('button', { name: 'Найти инструменты MCP', exact: true }).click();
  const preview = catalog.locator('.agent-mcp-review');
  await preview.getByRole('combobox', { name: 'Найденный инструмент MCP', exact: true }).selectOption(name);
  await preview.getByText('Запись', { exact: true }).waitFor();
  assert.deepEqual(JSON.parse(await preview.locator('.agent-mcp-schema').textContent()), schema);
  const confirm = preview.getByRole('checkbox', { name: 'Подтверждаю разрешение на изменение данных сервера', exact: true });
  const approve = preview.getByRole('button', { name: 'Разрешить запись MCP', exact: true });
  assert.equal(await confirm.isChecked(), false);
  assert.equal(await approve.isEnabled(), false);
  await confirm.check();
  await approve.click();
  await selection(page, name).waitFor();
}

async function publishAgent(page, endpoint) {
  await openAgentCatalog(page);
  await page.getByRole('button', { name: 'Создать агента', exact: true }).click();
  await page.getByRole('textbox', { name: 'Имя агента', exact: true }).fill(agentName);
  await publishRevision(page, 1);
  const catalog = page.getByRole('region', { name: 'Каталог инструментов MCP', exact: true });
  await catalog.getByRole('textbox', { name: 'Адрес сервера MCP', exact: true }).fill(endpoint);
  await grantWrite(page, catalog, primary);
  await grantWrite(page, catalog, sibling);
  assert.equal(await selection(page, primary).isChecked(), false);
  assert.equal(await selection(page, sibling).isChecked(), false);
  await selection(page, primary).check();
  await publishRevision(page, 2);

  const { tools } = await request(page, { type: 'mcp.list' });
  const grant = tools.find(tool => tool.name === primary);
  const unselected = tools.find(tool => tool.name === sibling);
  for (const tool of [grant, unselected]) {
    assert.equal(tool.endpoint, endpoint);
    assert.equal(tool.effect, 'write');
    assert.equal(tool.status, 'enabled');
  }
  const { agents } = await request(page, { type: 'agent.list' });
  const [first, second] = agents.find(agent => agent.name === agentName).revisions;
  assert.deepEqual(first.settings.mcpTools, []);
  assert.deepEqual(second.settings.mcpTools, [grant.id]);
  return { first, second, grant, unselected };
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

async function beginTurn(page, fixture, input) {
  let index = fixture.count + 1;
  await page.getByRole('textbox', { name: 'Сообщение для Pi', exact: true }).fill(input);
  await page.getByRole('button', { name: 'Отправить', exact: true }).click();
  let call = await fixture.waitFor(index);
  assert.equal(call.users.at(-1), input);
  const users = call.users;
  return {
    definitions: call.tools.filter(tool => tool.name.startsWith('mcp_')),
    async invoke(tool, value) {
      call.toolCall(`mcp_write_fixture_${index}`, tool, { value });
      call = await fixture.waitFor(++index);
      assert.deepEqual(call.users, users, 'The same running turn should receive the MCP tool result.');
      const result = call.context.findLast(message => message.role === 'tool');
      assert.ok(result);
      return result.text;
    },
    async finish(text) {
      call.reply(text);
      const history = page.getByRole('list', { name: 'История чата', exact: true });
      const prompt = page.getByText(input, { exact: true }).and(page.locator('.message-user .message-body'));
      const turn = history.locator('.turn[data-status="succeeded"]').filter({ has: prompt });
      await turn.getByText(text, { exact: true }).waitFor();
    },
  };
}

async function revokeDuringTurn(page, grant, chat) {
  await openAgentCatalog(page);
  const agent = page.getByRole('navigation', { name: 'Глобальные агенты', exact: true }).getByRole('button').filter({ hasText: agentName });
  await agent.click();
  const entry = page.getByRole('list', { name: 'Разрешения профиля MCP', exact: true }).locator(`[data-tool-id="${grant.id}"]`);
  await entry.getByRole('button', { name: 'Отозвать разрешение', exact: true }).click();
  await entry.getByRole('button', { name: 'Подтвердить отзыв', exact: true }).click();
  await entry.getByText('Разрешение отозвано', { exact: true }).waitFor();
  await page.getByRole('button', { name: chat.title, exact: true }).click();
  await page.getByRole('heading', { name: chat.title, exact: true }).waitFor();
  const history = page.getByRole('list', { name: 'История чата', exact: true });
  await history.locator('.turn[data-status="running"]').waitFor();
}

async function exercise(page, fixture, mcp, { first, second, grant, unselected }) {
  await openAgentChat(page, first);
  const old = await beginTurn(page, fixture, 'Проверьте исходную ревизию без записи.');
  assert.deepEqual(old.definitions, []);
  assert.equal(await old.invoke(alias(grant), 'старый чат не должен записать это'), `Tool ${alias(grant)} not found`);
  assert.deepEqual(mcp.calls, []);
  assert.deepEqual(mcp.values, { [primary]: initialValue, [sibling]: initialValue });
  await old.finish('Первая ревизия завершила проверку.');

  const chat = await openAgentChat(page, second);
  const current = await beginTurn(page, fixture, 'Проверьте точную запись и отзыв доступа.');
  assert.deepEqual(current.definitions.map(tool => tool.name), [alias(grant)]);
  assert.deepEqual(current.definitions[0].parameters.properties, schema.properties);
  assert.equal(await current.invoke(alias(unselected), 'соседний инструмент не выбран'), `Tool ${alias(unselected)} not found`);
  assert.deepEqual(mcp.calls, []);
  assert.equal(await current.invoke(alias(grant), writtenValue), writeReply);
  assert.deepEqual(mcp.calls, [{ name: primary, arguments: { value: writtenValue } }]);
  assert.deepEqual(mcp.values, { [primary]: writtenValue, [sibling]: initialValue });

  await revokeDuringTurn(page, grant, chat);
  assert.equal(await current.invoke(alias(grant), 'не должно сохраниться после отзыва'), 'Вызов инструмента MCP отклонён.');
  assert.deepEqual(mcp.calls, [{ name: primary, arguments: { value: writtenValue } }]);
  assert.deepEqual(mcp.values, { [primary]: writtenValue, [sibling]: initialValue });
  await current.finish('Запись выполнена один раз. Повторный вызов отклонён.');
  assert.equal(fixture.count, 6);
}

async function main() {
  const [option, packagePath, ...unexpected] = process.argv.slice(2);
  assert.ok(option === undefined || (option === '--distribution' && packagePath && unexpected.length === 0),
    'Usage: node tests/desktop/mcp-write.cjs [--distribution <package-outside-source-tree>]');
  const distribution = packagePath ? await realpath(resolve(packagePath)) : undefined;
  if (distribution) {
    const fromSource = relative(await realpath(repo), distribution);
    assert.ok(isAbsolute(fromSource) || fromSource.startsWith(`..${sep}`), 'Use a package outside the source tree.');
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
    const env = { ...fixture.environment, PIPA_PROFILE_DIR: profile };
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
    await app.evaluate(({ dialog }, folder) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] }); }, project);
    await page.getByRole('button', { name: 'Открыть папку' }).click();
    await page.getByRole('button', { name: 'Новый чат', exact: true }).waitFor();
    const agent = await publishAgent(page, mcp.endpoint);
    await exercise(page, fixture, mcp, agent);
    console.log('Electron verified explicit MCP write rights, one selected effect, immutable old revision and revocation during the same active turn.');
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
