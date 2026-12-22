import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import type { AgentDefinition, AgentSettings, Conversation, Project, Snapshot, Turn } from '../../packages/contracts';
import type { McpToolDescriptor } from '../../packages/contracts/mcp';
import type { WorkflowDefinition, WorkflowGraph } from '../../packages/contracts/workflow';
import { Core } from '../../packages/core/core';
import type { PiTurnResult } from '../../packages/pi-adapter/src';
import { exchangeMcpTool, type McpConnectionOptions } from '../../packages/pi-adapter/src/mcp-channel';

const windowsOnly = { skip: process.platform !== 'win32', timeout: 15_000 };
const approvedSchema = { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false };
const reading: McpToolDescriptor = { name: 'read_status', description: 'Read one local status.', inputSchema: approvedSchema,
  annotations: { readOnlyHint: true, openWorldHint: false } };
const summary: McpToolDescriptor = { ...reading, name: 'read_summary', description: 'Read a local summary.' };
const mutator: McpToolDescriptor = { ...reading, name: 'change_record', description: 'Change a local record.',
  annotations: { ...reading.annotations, destructiveHint: true } };
const writing: McpToolDescriptor = { ...mutator, annotations: { readOnlyHint: false, openWorldHint: false, destructiveHint: true } };
const settings: AgentSettings = { name: 'Чтение MCP', description: '', avatar: 'grid', avatarTone: 'iris',
  model: 'default', thinking: 'default', instructions: '', piTools: [], mcpTools: [] };
const approvedArgs = { key: 'PRIVATE_MCP_ARGUMENT' };
const toolText = 'PRIVATE_MCP_RESULT';

type Frame = { id?: number; method: string; params?: Record<string, unknown> };
type JournalRow = { conversationId: string; turnId: string; toolId: string; toolCallId: string; status: string };

function profile(t: TestContext): string {
  const tmp = realpathSync(tmpdir());
  const directory = mkdtempSync(join(tmp, 'pi-pa-mcp-runtime-'));
  t.after(() => {
    const target = realpathSync(directory);
    assert.equal(dirname(target), tmp);
    assert.ok(basename(target).startsWith('pi-pa-mcp-runtime-'));
    rmSync(target, { recursive: true, force: true, maxRetries: 3 });
  });
  return directory;
}

function reply(response: ServerResponse, frame: Frame, result: unknown) {
  response.writeHead(200, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result }));
}

async function localMcp(t: TestContext, options: { loseReply?: boolean; onCall?: () => void; includeWrite?: boolean } = {}) {
  const calls: Array<Frame['params']> = [];
  const callHosts: Array<string | undefined> = [];
  const tools = [reading, summary, options.includeWrite ? writing : mutator];
  let writeResultError = false;
  let nextListing: { entered: ReturnType<typeof Promise.withResolvers<void>>; finish: ReturnType<typeof Promise.withResolvers<void>> } | undefined;
  const server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const frame = JSON.parse(text) as Frame;
    switch (frame.method) {
      case 'initialize':
        return reply(response, frame, { protocolVersion: '2025-11-25', capabilities: { tools: {} },
          serverInfo: { name: 'pi-pa-runtime-fixture', version: '1' } });
      case 'notifications/initialized': response.writeHead(202).end(); return;
      case 'tools/list': {
        const gate = nextListing;
        if (gate) {
          nextListing = undefined;
          gate.entered.resolve();
          await gate.finish.promise;
        }
        return reply(response, frame, { tools });
      }
      case 'tools/call':
        calls.push(frame.params);
        callHosts.push(request.headers.host);
        options.onCall?.();
        if (options.loseReply) { request.socket.destroy(); return; }
        return reply(response, frame, { content: [{ type: 'text', text: toolText }],
          isError: frame.params?.name === writing.name && writeResultError });
      default: response.writeHead(405).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  return { endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, calls, callHosts, tools,
    setWriteResultError(value: boolean) { writeResultError = value; },
    holdNextListing() {
      const entered = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      nextListing = { entered, finish };
      return { entered: entered.promise, reply: () => finish.resolve() };
    },
  };
}

function journal(directory: string): JournalRow[] {
  const db = new DatabaseSync(join(directory, 'state.sqlite'), { readOnly: true });
  try {
    const rows = db.prepare(`SELECT conversation_id AS conversationId, turn_id AS turnId, tool_id AS toolId,
      tool_call_id AS toolCallId, status FROM mcp_invocations ORDER BY rowid`).all() as unknown as JournalRow[];
    return rows.map(row => ({ ...row }));
  } finally { db.close(); }
}

async function until<Value>(find: () => Value | undefined | Promise<Value | undefined>, label: string): Promise<Value> {
  for (let attempt = 0; attempt < 400; attempt++) {
    const value = await find();
    if (value !== undefined) return value;
    await wait(10);
  }
  assert.fail('Timed out waiting for ' + label);
}

function workspace(directory: string) {
  const prompts = new Map<string, { connection: McpConnectionOptions | undefined; complete(): void }>();
  const sessions: Array<McpConnectionOptions | undefined> = [];
  const core = new Core(directory, async ({ mcp }) => {
    sessions.push(mcp);
    let current: ReturnType<typeof Promise.withResolvers<PiTurnResult>> | undefined;
    return {
      prompt(message) {
        const turn = Promise.withResolvers<PiTurnResult>();
        current = turn;
        prompts.set(message, { connection: mcp, complete: () => turn.resolve({ status: 'succeeded' }) });
        return turn.promise;
      },
      async abort() { current?.resolve({ status: 'cancelled' }); },
      async close() { current?.resolve({ status: 'cancelled' }); },
    };
  }, () => {});
  async function send(conversationId: string, message: string): Promise<Turn> {
    const turn = await core.handle({ type: 'turn.send', conversationId, requestId: randomUUID(), message });
    assert.ok('conversationId' in turn && 'message' in turn && 'text' in turn);
    return turn;
  }
  const status = (turn: Turn, wanted: Turn['status']) => until(async () => {
    const snapshot = await core.handle({ type: 'snapshot', conversationId: turn.conversationId }) as Snapshot;
    return snapshot.turns.find(item => item.id === turn.id && item.status === wanted);
  }, `turn ${turn.id} ${wanted}`);
  async function prompt(conversationId: string, message: string) {
    const turn = await send(conversationId, message);
    const active = await until(() => prompts.get(message), 'fake Pi prompt');
    return { ...active, turn, async finish(expected:Turn['status']='succeeded') { active.complete(); await status(turn, expected); } };
  }
  return { core, sessions, send, status, prompt };
}

async function trust(core: Core, discoveryId: string, toolName: string, effect?: 'read' | 'write') {
  const grant = await core.handle({ type: 'mcp.trust', discoveryId, toolName, ...(effect ? { effect } : {}) });
  assert.ok('kind' in grant && grant.kind === 'mcp_grant');
  assert.equal(grant.tool.status, 'enabled');
  return grant.tool;
}

async function publish(core: Core, id: string, expectedVersion: number, toolId: string) {
  const draft = await core.handle({ type: 'agent.save', id, expectedVersion, settings: { ...settings, mcpTools: [toolId] } }) as AgentDefinition;
  return await core.handle({ type: 'agent.publish', id, expectedVersion: draft.draftVersion }) as AgentDefinition;
}

async function chat(core: Core, projectId: string, agentRevisionId?: string) {
  return await core.handle({ type: 'conversation.create', projectId, ...(agentRevisionId ? { agentRevisionId } : {}) }) as Conversation;
}

test('Core pins registered read tools per revision and blocks unapproved, invalid, changed and revoked calls', windowsOnly, async t => {
  const directory = profile(t);
  const local = await localMcp(t);
  const app = workspace(directory);
  const { core } = app;
  let gate: ReturnType<typeof local.holdNextListing> | undefined;
  try {
    const project = await core.handle({ type: 'project.create', root: directory }) as Project;
    const discovered = await core.handle({ type: 'mcp.discover', endpoint: local.endpoint });
    assert.ok('kind' in discovered && discovered.kind === 'mcp_discovery');
    assert.deepEqual(discovered.tools.map(tool => [tool.name, tool.canTrust]), [
      [reading.name, true], [summary.name, true], [mutator.name, false],
    ]);
    await assert.rejects(core.handle({ type: 'mcp.trust', discoveryId: discovered.discoveryId, toolName: mutator.name }));
    const read = await trust(core, discovered.discoveryId, reading.name);
    const other = await trust(core, discovered.discoveryId, summary.name);
    const id = randomUUID();
    const first = await publish(core, id, 0, read.id);
    const second = await publish(core, id, first.draftVersion, other.id);
    const pinned = await chat(core, project.id, first.revisions[0].id);
    const updated = await chat(core, project.id, second.revisions.at(-1)?.id);
    const ordinary = await chat(core, project.id);
    const plain = await app.prompt(ordinary.id, 'Обычный чат');
    assert.deepEqual(plain.connection?.tools.map(tool => tool.id).sort(), [read.id, other.id].sort());
    await plain.finish();
    await core.handle({ type: 'conversation.mode', conversationId: ordinary.id, mode: 'ask', expectedVersion: 0 });
    const restricted = await app.prompt(ordinary.id, 'Только чтение проекта');
    assert.equal(restricted.connection, undefined);
    await restricted.finish();
    const newer = await app.prompt(updated.id, 'Новая ревизия');
    assert.deepEqual(newer.connection?.tools.map(tool => tool.id), [other.id]);
    await newer.finish();

    const older = await app.prompt(pinned.id, 'Закреплённая ревизия');
    const connection = older.connection;
    assert.ok(connection);
    assert.deepEqual(connection.tools.map(tool => tool.id), [read.id]);
    const fakeMutator = randomUUID();
    const forged = { ...connection, tools: [...connection.tools, { id: fakeMutator, description: mutator.description!, inputSchema: approvedSchema },
      { id: other.id, description: summary.description!, inputSchema: approvedSchema }] };
    assert.equal((await exchangeMcpTool(forged, fakeMutator, 'unapproved-mutator', approvedArgs)).kind, 'rejected');
    assert.equal((await exchangeMcpTool(forged, other.id, 'other-revision', approvedArgs)).kind, 'rejected');
    assert.equal((await exchangeMcpTool(connection, read.id, 'invalid-arguments', { key: 42 })).kind, 'rejected');

    local.tools[0] = { ...reading, inputSchema: { ...approvedSchema, additionalProperties: true } };
    assert.equal((await exchangeMcpTool(connection, read.id, 'changed-definition', approvedArgs)).kind, 'rejected');
    assert.deepEqual(local.calls, []);
    local.tools[0] = reading;
    assert.deepEqual(await exchangeMcpTool(connection, read.id, 'confirmed', approvedArgs),
      { kind: 'returned', isError: false, text: toolText, truncated: false });
    assert.equal((await exchangeMcpTool(connection, read.id, 'confirmed', approvedArgs)).kind, 'rejected');

    gate = local.holdNextListing();
    const racing = exchangeMcpTool(connection, read.id, 'revoked-before-dispatch', approvedArgs);
    await gate.entered;
    const revoked = await core.handle({ type: 'mcp.disable', toolId: read.id });
    assert.ok('kind' in revoked && revoked.kind === 'mcp_grant' && revoked.tool.status === 'disabled');
    gate.reply();
    assert.equal((await racing).kind, 'rejected');
    assert.equal((await exchangeMcpTool(connection, read.id, 'already-revoked', approvedArgs)).kind, 'rejected');
    assert.deepEqual(local.calls, [{ name: reading.name, arguments: approvedArgs }]);
    assert.deepEqual(journal(directory), [
      ['invalid-arguments', 'rejected'], ['changed-definition', 'rejected'], ['confirmed', 'returned'], ['revoked-before-dispatch', 'rejected'],
    ].map(([toolCallId, status]) => ({ conversationId: pinned.id, turnId: older.turn.id, toolId: read.id, toolCallId, status })));
    await older.finish();
    const reused = await app.prompt(pinned.id, 'Существующая сессия после отзыва');
    assert.equal(reused.connection?.token, connection.token);
    assert.equal((await exchangeMcpTool(connection, read.id, 'later-turn', approvedArgs)).kind, 'rejected');
    await reused.finish();
    assert.equal(local.calls.length, 1);
    assert.equal(app.sessions.length, 4);

    const graph: WorkflowGraph = { name: 'Схема с MCP', nodes: [
      { id: 'start', kind: 'start', label: 'Начало', position: { x: 0, y: 1 }, detail: '' },
      { id: 'agent', kind: 'agent', label: 'Агент', position: { x: 1, y: 1 }, detail: 'Проверить', agentRevisionId: pinned.agentRevisionId!, resultFormat: 'text' },
      { id: 'end', kind: 'end', label: 'Конец', position: { x: 2, y: 1 }, detail: '' },
    ], edges: [{ id: 'next', source: 'start', target: 'agent', branch: 'next' }, { id: 'end', source: 'agent', target: 'end', branch: 'next' }] };
    const draft = await core.handle({ type: 'workflow.save', id: randomUUID(), expectedVersion: 0, graph }) as WorkflowDefinition;
    const flow = await core.handle({ type: 'workflow.publish', id: draft.id, expectedVersion: draft.draftVersion }) as WorkflowDefinition;
    await assert.rejects(core.handle({ type: 'workflow.run.start', projectId: project.id,
      requestId: randomUUID(), revisionId: flow.revisions[0].id, input: 'Проверка' }), /MCP/);
    assert.equal(app.sessions.length, 4);
    assert.equal(local.calls.length, 1);
  } finally {
    gate?.reply();
    await core.close();
  }
});

test('connection loss persists unknown and fences the tool after restart; copying the database does not confer authority', windowsOnly, async t => {
  const directory = profile(t);
  const copied = profile(t);
  let atPost: JournalRow[] = [];
  const local = await localMcp(t, { loseReply: true, onCall: () => { atPost = journal(directory); } });
  const app = workspace(directory);
  let reopened: ReturnType<typeof workspace> | undefined;
  let restored: ReturnType<typeof workspace> | undefined;
  try {
    const project = await app.core.handle({ type: 'project.create', root: directory }) as Project;
    const found = await app.core.handle({ type: 'mcp.discover', endpoint: local.endpoint });
    assert.ok('kind' in found && found.kind === 'mcp_discovery');
    const grant = await trust(app.core, found.discoveryId, reading.name);
    const agent = await publish(app.core, randomUUID(), 0, grant.id);
    const conversation = await chat(app.core, project.id, agent.revisions[0].id);
    const first = await app.prompt(conversation.id, 'Вызов со сбросом соединения');
    assert.ok(first.connection);
    assert.equal((await exchangeMcpTool(first.connection, grant.id, 'lost', approvedArgs)).kind, 'unknown');
    assert.deepEqual(atPost, [{ conversationId: conversation.id, turnId: first.turn.id, toolId: grant.id, toolCallId: 'lost', status: 'dispatched' }]);
    const unknown = [{ ...atPost[0], status: 'unknown' }];
    assert.deepEqual(journal(directory), unknown);
    await first.finish('interrupted');
    await app.core.close();

    reopened = workspace(directory);
    const listed = await reopened.core.handle({ type: 'mcp.list' });
    assert.ok('kind' in listed && listed.kind === 'mcp_catalog' && listed.tools.find(tool => tool.id === grant.id)?.status === 'enabled');
    assert.equal(reopened.sessions.length, 0);
    assert.deepEqual(local.calls, [{ name: reading.name, arguments: approvedArgs }]);
    await assert.rejects(reopened.send(conversation.id, 'Продолжение после перезапуска'), /исход .* неизвестен/i);
    assert.equal(reopened.sessions.length,0);
    assert.deepEqual(journal(directory), unknown);
    assert.equal(local.calls.length, 1);
    await reopened.core.close();

    copyFileSync(join(directory, 'state.sqlite'), join(copied, 'state.sqlite'));
    restored = workspace(copied);
    const imported = await restored.core.handle({ type: 'mcp.list' });
    assert.ok('kind' in imported && imported.kind === 'mcp_catalog' && imported.tools.find(tool => tool.id === grant.id)?.status === 'unverified');
    const snapshot=await restored.core.handle({type:'snapshot',conversationId:conversation.id}) as Snapshot;
    const recovered=snapshot.conversations.find(item=>item.id===conversation.id)!;
    assert.deepEqual(recovered.queueRecovery,{turnIds:[first.turn.id],worker:'stopped'});
    await restored.core.handle({type:'chat.recover',conversationId:conversation.id,requestId:randomUUID(),
      version:recovered.queueRecoveryVersion!,turnIds:[first.turn.id]});
    const blocked = await restored.send(conversation.id, 'Чат в профиле с копией SQLite');
    const failed = await restored.status(blocked, 'failed');
    assert.match(failed.error ?? '', /Разрешение MCP недоступно/);
    assert.equal(restored.sessions.length, 0);
    assert.equal(local.calls.length, 1);
  } finally {
    await restored?.core.close();
    await reopened?.core.close();
    await app.core.close();
  }
});

test('a pinned write requires explicit trust and fences uncertain effects across chats, grants and restart', windowsOnly, async t => {
  const directory = profile(t);
  const local = await localMcp(t, { includeWrite: true });
  let app = workspace(directory);
  let gate: ReturnType<typeof local.holdNextListing> | undefined;
  try {
    const project = await app.core.handle({ type: 'project.create', root: directory }) as Project;
    const discover = async (endpoint = local.endpoint) => {
      const result = await app.core.handle({ type: 'mcp.discover', endpoint });
      assert.ok('kind' in result && result.kind === 'mcp_discovery');
      return result;
    };
    const catalog = await discover();
    const discovered = catalog.tools.find(tool => tool.name === writing.name);
    assert.ok(discovered);
    assert.equal(discovered.canTrust, true);
    assert.equal(discovered.effect, 'write');
    assert.equal(discovered.destructive, true);
    const legacy = { type: 'mcp.trust', discoveryId: catalog.discoveryId, toolName: writing.name } as const;
    await assert.rejects(app.core.handle(legacy));
    const grant = await trust(app.core, catalog.discoveryId, writing.name, 'write');
    assert.equal(grant.effect, 'write');
    assert.equal(grant.destructive, true);
    await assert.rejects(app.core.handle(legacy));
    const agent = await publish(app.core, randomUUID(), 0, grant.id);
    const agentRevisionId = agent.revisions[0].id;
    const graph: WorkflowGraph = { name: 'Write must stay in named chats', nodes: [
      { id: 'start', kind: 'start', label: 'Start', position: { x: 0, y: 0 }, detail: '' },
      { id: 'agent', kind: 'agent', label: 'Agent', position: { x: 1, y: 0 }, detail: '', agentRevisionId },
      { id: 'end', kind: 'end', label: 'End', position: { x: 2, y: 0 }, detail: '' },
    ], edges: [{ id: 'a', source: 'start', target: 'agent', branch: 'next' }, { id: 'b', source: 'agent', target: 'end', branch: 'next' }] };
    const draft = await app.core.handle({ type: 'workflow.save', id: randomUUID(), expectedVersion: 0, graph }) as WorkflowDefinition;
    const workflow = await app.core.handle({ type: 'workflow.publish', id: draft.id, expectedVersion: draft.draftVersion }) as WorkflowDefinition;
    await assert.rejects(app.core.handle({ type: 'workflow.run.start', projectId: project.id,
      revisionId: workflow.revisions[0].id, requestId: randomUUID(), input: 'Test' }), /MCP/);
    assert.deepEqual(app.sessions, []);
    const first = await chat(app.core, project.id, agentRevisionId);
    const other = await chat(app.core, project.id, agentRevisionId);
    const active = await app.prompt(first.id, 'Call approved write');
    assert.ok(active.connection);
    local.tools[2] = { ...writing, annotations: { ...writing.annotations, destructiveHint: false } };
    assert.equal((await exchangeMcpTool(active.connection, grant.id, 'changed-effect-hint', approvedArgs)).kind, 'rejected');
    local.tools[2] = { ...writing, inputSchema: { ...approvedSchema, additionalProperties: true } };
    assert.equal((await exchangeMcpTool(active.connection, grant.id, 'changed-schema', approvedArgs)).kind, 'rejected');
    assert.equal(local.calls.length, 0);
    local.tools[2] = writing;
    assert.equal((await exchangeMcpTool(active.connection, grant.id, 'confirmed-write', approvedArgs)).kind, 'returned');
    assert.equal((await exchangeMcpTool(active.connection, grant.id, 'confirmed-write', approvedArgs)).kind, 'rejected');
    const second = await app.prompt(other.id, 'Call from another chat');
    assert.ok(second.connection);
    local.setWriteResultError(true);
    gate = local.holdNextListing();
    const uncertain = exchangeMcpTool(active.connection, grant.id, 'uncertain-write', approvedArgs);
    await gate.entered;
    assert.equal((await exchangeMcpTool(second.connection, grant.id, 'cross-chat-while-reserved', approvedArgs)).kind, 'rejected');
    assert.equal(local.calls.length, 1);
    gate.reply();
    assert.deepEqual(await uncertain, { kind: 'unknown', reason: 'broker' });
    assert.equal((await exchangeMcpTool(second.connection, grant.id, 'cross-chat', approvedArgs)).kind, 'rejected');
    await active.finish('interrupted');
    await second.finish();
    assert.equal(local.calls.length, 2);
    assert.deepEqual(journal(directory).map(row => row.status), ['rejected', 'rejected', 'returned', 'unknown']);
    await app.core.close();

    app = workspace(directory);
    const replacementCatalog = await discover();
    const replacementGrant = await trust(app.core, replacementCatalog.discoveryId, writing.name, 'write');
    assert.notEqual(replacementGrant.id, grant.id);
    const replacementAgent = await publish(app.core, agent.id, agent.draftVersion, replacementGrant.id);
    const replacement = await chat(app.core, project.id, replacementAgent.revisions.at(-1)?.id);
    const retried = await app.prompt(replacement.id, 'Try replacement grant');
    assert.ok(retried.connection);
    assert.equal((await exchangeMcpTool(retried.connection, replacementGrant.id, 'reissue', approvedArgs)).kind, 'rejected');
    await retried.finish();
    const localhost = new URL(local.endpoint);
    localhost.hostname = 'localhost';
    const aliasCatalog = await discover(localhost.href);
    const aliasGrant = await trust(app.core, aliasCatalog.discoveryId, writing.name, 'write');
    assert.equal(aliasGrant.endpoint, localhost.href);
    const aliasAgent = await publish(app.core, agent.id, replacementAgent.draftVersion, aliasGrant.id);
    const aliasChat = await chat(app.core, project.id, aliasAgent.revisions.at(-1)?.id);
    const alias = await app.prompt(aliasChat.id, 'Try the localhost address');
    assert.ok(alias.connection);
    assert.equal((await exchangeMcpTool(alias.connection, aliasGrant.id, 'via-localhost', approvedArgs)).kind, 'rejected');
    assert.equal(local.calls.length, 2);
    const inbox = await app.core.handle({ type: 'recovery.list', projectId: project.id });
    assert.ok('kind' in inbox && inbox.kind === 'recovery_inbox');
    const item = inbox.items.find(candidate => candidate.kind === 'mcp_invocation');
    assert.ok(item);
    assert.equal(item.conversationId, first.id);
    await app.core.handle({ type: 'mcp.recovery.review', conversationId: first.id, invocationId: item.invocationId, requestId: randomUUID() });
    local.setWriteResultError(false);
    assert.equal((await exchangeMcpTool(alias.connection, aliasGrant.id, 'new-after-review', approvedArgs)).kind, 'returned');
    assert.deepEqual(local.callHosts, [new URL(local.endpoint).host, new URL(local.endpoint).host, localhost.host]);
    gate = local.holdNextListing();
    const revoked = exchangeMcpTool(alias.connection, aliasGrant.id, 'revoked-before-dispatch', approvedArgs);
    await gate.entered;
    await app.core.handle({ type: 'mcp.disable', toolId: aliasGrant.id });
    gate.reply();
    assert.equal((await revoked).kind, 'rejected');
    assert.equal(local.calls.length, 3);
    await alias.finish();
  } finally {
    gate?.reply();
    await app.core.close();
  }
});
