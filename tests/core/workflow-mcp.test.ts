import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import type { AgentDefinition, AgentSettings, DesktopValue, Project } from '../../packages/contracts';
import type { McpToolDescriptor } from '../../packages/contracts/mcp';
import type { WorkflowDefinition, WorkflowGraph } from '../../packages/contracts/workflow';
import type { WorkflowRun, WorkflowRunRequest, WorkflowRunStatus } from '../../packages/contracts/workflow-run';
import { Core } from '../../packages/core/core';
import { exchangeMcpTool } from '../../packages/pi-adapter/src/mcp-channel';

const windowsOnly = { skip: process.platform !== 'win32', timeout: 15_000 };
const tool: McpToolDescriptor = { name: 'read_status', description: 'Read one local job status.',
  inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false },
  annotations: { readOnlyHint: true, openWorldHint: false } };
const statusText = 'The local fixture is ready.';
const args = { key: 'workflow-test' };
const agentSettings: AgentSettings = { name: 'Проверка через MCP', description: '', avatar: 'grid', avatarTone: 'iris',
  model: 'default', thinking: 'default', instructions: 'Проверь состояние.', piTools: ['read'], mcpTools: [] };

function profile(t: TestContext): string {
  const tmp = realpathSync(tmpdir());
  const directory = mkdtempSync(join(tmp, 'pi-pa-workflow-mcp-'));
  t.after(() => {
    const resolved = realpathSync(directory);
    assert.equal(dirname(resolved), tmp);
    assert.ok(basename(resolved).startsWith('pi-pa-workflow-mcp-'));
    rmSync(resolved, { recursive: true, force: true, maxRetries: 3 });
  });
  return directory;
}

async function localMcp(t: TestContext, dropReply = false) {
  const calls: unknown[] = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const frame = JSON.parse(body) as { id?: number; method: string; params?: unknown };
    const reply = (result: unknown) => response.writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result }));
    switch (frame.method) {
      case 'initialize':
        return reply({ protocolVersion: '2025-11-25', capabilities: { tools: {} },
          serverInfo: { name: 'pipa-workflow-mcp-fixture', version: '1' } });
      case 'notifications/initialized': return response.writeHead(202).end();
      case 'tools/list': return reply({ tools: [tool] });
      case 'tools/call':
        calls.push(frame.params);
        if (dropReply) return request.socket.destroy();
        return reply({ isError: false, content: [{ type: 'text', text: statusText }] });
      default: return response.writeHead(405).end();
    }
  });
  await new Promise<void>((ready, reject) => server.once('error', reject).listen(0, '127.0.0.1', ready));
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  return { calls, endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` };
}

async function publishAgent(core: Core, id: string, expectedVersion: number, mcpTools: string[]): Promise<AgentDefinition> {
  const draft = await core.handle({ type: 'agent.save', id, expectedVersion, settings: { ...agentSettings, mcpTools } }) as AgentDefinition;
  return await core.handle({ type: 'agent.publish', id, expectedVersion: draft.draftVersion }) as AgentDefinition;
}

async function publishWorkflow(core: Core, root: string, endpoint: string) {
  const project = await core.handle({ type: 'project.create', root }) as Project;
  const discovery = await core.handle({ type: 'mcp.discover', endpoint });
  assert.ok('kind' in discovery && discovery.kind === 'mcp_discovery');
  assert.deepEqual(discovery.tools.map(item => [item.name, item.canTrust]), [[tool.name, true]]);
  const permission = await core.handle({ type: 'mcp.trust', discoveryId: discovery.discoveryId, toolName: tool.name });
  assert.ok('kind' in permission && permission.kind === 'mcp_grant');
  const agent = await publishAgent(core, randomUUID(), 0, [permission.tool.id]);
  const agentRevisionId = agent.revisions[0].id;
  const graph: WorkflowGraph = { name: 'Проверка MCP', nodes: [
    { id: 'start', kind: 'start', label: 'Начало', position: { x: 0, y: 0 }, detail: '' },
    { id: 'read', kind: 'agent', label: 'Первое чтение', position: { x: 1, y: 0 }, detail: 'Прочитай состояние.', agentRevisionId },
    { id: 'approval', kind: 'approval', label: 'Согласование', position: { x: 2, y: 0 }, detail: 'Продолжить проверку?' },
    { id: 'read-after-approval', kind: 'agent', label: 'Повторное чтение', position: { x: 3, y: 0 }, detail: 'Проверь перед завершением.', agentRevisionId },
    { id: 'end', kind: 'end', label: 'Финиш', position: { x: 4, y: 0 }, detail: '' },
  ], edges: [
    { id: 'start-read', source: 'start', target: 'read', branch: 'next' },
    { id: 'read-approval', source: 'read', target: 'approval', branch: 'next' },
    { id: 'approve-read', source: 'approval', target: 'read-after-approval', branch: 'approve' },
    { id: 'reject-end', source: 'approval', target: 'end', branch: 'reject' },
    { id: 'read-end', source: 'read-after-approval', target: 'end', branch: 'next' },
  ] };
  const draft = await core.handle({ type: 'workflow.save', id: randomUUID(), expectedVersion: 0, graph }) as WorkflowDefinition;
  const definition = await core.handle({ type: 'workflow.publish', id: draft.id, expectedVersion: draft.draftVersion }) as WorkflowDefinition;
  const start = { type: 'workflow.run.start', projectId: project.id, revisionId: definition.revisions[0].id,
    requestId: randomUUID(), input: 'Проверка известного сервера' } as const;
  return { agent, agentRevisionId, grant: permission.tool, start };
}

function workflowRun(value: DesktopValue): WorkflowRun {
  assert.ok('activations' in value);
  return value;
}

async function waitFor(core: Core, id: string, expected: WorkflowRunStatus): Promise<WorkflowRun> {
  let latest: WorkflowRun | undefined;
  for (let attempt = 0; attempt < 160; attempt++) {
    latest = workflowRun(await core.handle({ type: 'workflow.run.get', runId: id }));
    if (latest.status === expected) return latest;
    if (['succeeded', 'failed', 'cancelled', 'interrupted', 'accepted_partial'].includes(latest.status)) break;
    await wait(10);
  }
  assert.fail(`Expected ${expected}, found ${latest?.status}: ${latest?.error ?? ''}`);
}

test('a serial step uses its pinned MCP grant and revocation prevents later work without losing approval or replay', windowsOnly, async t => {
  const directory = profile(t);
  const local = await localMcp(t);
  let grantId: string;
  let opened = 0;
  const open: ConstructorParameters<typeof Core>[1] = async options => {
    opened++;
    assert.deepEqual(options.agent?.mcpTools, [grantId]);
    assert.deepEqual(options.agent?.piTools, ['read']);
    const connection = options.mcp;
    assert.ok(connection);
    assert.deepEqual(connection.tools.map(item => item.id), [grantId]);
    return {
      async prompt(_message, onText) {
        const result = await exchangeMcpTool(connection, grantId, 'workflow-read', args);
        assert.deepEqual(result, { kind: 'returned', isError: false, text: statusText, truncated: false });
        onText(statusText);
        return { status: 'succeeded' };
      },
      async abort() {}, async close() {},
    };
  };
  let core = new Core(directory, open, () => undefined);
  try {
    const { agent, agentRevisionId, grant, start } = await publishWorkflow(core, directory, local.endpoint);
    grantId = grant.id;
    const updated = await publishAgent(core, agent.id, agent.draftVersion, []);
    assert.deepEqual(updated.revisions.at(-1)?.settings.mcpTools, []);
    const initial = workflowRun(await core.handle(start));
    const waiting = await waitFor(core, initial.id, 'waiting_approval');
    const read = waiting.activations.find(step => step.nodeId === 'read')!;
    assert.ok(read.conversationId && read.turnId);
    const chat = await core.handle({ type: 'snapshot', conversationId: read.conversationId });
    assert.ok('conversations' in chat);
    assert.equal(chat.conversations.find(item => item.id === read.conversationId)?.agentRevisionId, agentRevisionId);
    const [approval] = waiting.approvals;
    assert.deepEqual(approval.evidence, { kind: 'agent_text', text: statusText, turnId: read.turnId });
    assert.deepEqual(local.calls, [{ name: tool.name, arguments: args }]);

    await core.handle({ type: 'mcp.disable', toolId: grantId });
    assert.deepEqual(await core.handle(start), waiting);
    await assert.rejects(core.handle({ ...start, requestId: randomUUID() }), /MCP/);
    const approve = { type: 'workflow.approval.decide', approvalId: approval.id, expectedVersion: approval.version,
      requestId: randomUUID(), evidenceHash: approval.evidenceHash, decision: 'approve' } as const;
    await core.handle(approve);
    const blocked = await waitFor(core, initial.id, 'failed');
    assert.equal(blocked.approvals[0].status, 'approved');
    assert.equal(blocked.approvals[0].evidenceHash, approval.evidenceHash);
    assert.equal(blocked.activations.at(-1)?.nodeId, 'read-after-approval');
    assert.equal(blocked.activations.at(-1)?.status, 'failed');
    assert.match(blocked.error ?? '', /MCP/);
    assert.equal(opened, 1);

    await core.close();
    core = new Core(directory, open, () => undefined);
    assert.deepEqual(await core.handle(start), blocked);
    assert.deepEqual(await core.handle(approve), blocked);
    assert.deepEqual(local.calls, [{ name: tool.name, arguments: args }]);
    assert.equal(opened, 1);
  } finally { await core.close(); }
});

test('a lost workflow MCP reply interrupts the run despite a successful final Pi reply and does not replay', windowsOnly, async t => {
  const directory = profile(t);
  const local = await localMcp(t, true);
  let grantId: string;
  let opened = 0;
  const open: ConstructorParameters<typeof Core>[1] = async options => {
    opened++;
    const connection = options.mcp;
    assert.ok(connection);
    return {
      async prompt(_message, onText) {
        const result = await exchangeMcpTool(connection, grantId, 'lost', args);
        assert.equal(result.kind, 'unknown');
        const retried = await exchangeMcpTool(connection, grantId, 'blind-retry', args);
        assert.equal(retried.kind, 'rejected');
        onText('Pi returned a contradictory claim of success.');
        return { status: 'succeeded' };
      },
      async abort() {}, async close() {},
    };
  };
  let core = new Core(directory, open, () => undefined);
  try {
    const { grant, start } = await publishWorkflow(core, directory, local.endpoint);
    grantId = grant.id;
    const initial = workflowRun(await core.handle(start));
    const interrupted = await waitFor(core, initial.id, 'interrupted');
    assert.deepEqual(interrupted.activations.map(step => [step.nodeId, step.status]), [['start', 'succeeded'], ['read', 'interrupted']]);
    assert.deepEqual(interrupted.approvals, []);
    const read = interrupted.activations[1];
    const inbox = await core.handle({ type: 'recovery.list', projectId: start.projectId });
    assert.ok('kind' in inbox && inbox.kind === 'recovery_inbox');
    const invocation = inbox.items.find(item => item.kind === 'mcp_invocation');
    assert.ok(invocation && invocation.conversationId === read.conversationId && invocation.turnId === read.turnId);

    await core.close();
    core = new Core(directory, open, () => undefined);
    assert.deepEqual(await core.handle(start), interrupted);
    await assert.rejects(core.handle({ type: 'workflow.activation.retry', runId: initial.id, activationId: read.id,
      requestId: randomUUID(), expectedAttempt: 1 }), /повтор/);
    assert.deepEqual(await core.handle({ type: 'recovery.list', projectId: start.projectId }), inbox);
    assert.deepEqual(local.calls, [{ name: tool.name, arguments: args }]);
    assert.equal(opened, 1);
  } finally { await core.close(); }
});

test('human rework rechecks the selected MCP grant before superseding its accepted result', windowsOnly, async t => {
  const directory = profile(t);
  const local = await localMcp(t);
  const feedback = 'Уточни статус по тому же источнику.';
  const revisedText = `Уточнение: ${statusText}`;
  let grantId: string;
  const core = new Core(directory, async ({ mcp }) => {
    assert.ok(mcp);
    return {
      async prompt(message, onText) {
        const result = await exchangeMcpTool(mcp, grantId, 'review-status', args);
        assert.deepEqual(result, { kind: 'returned', isError: false, text: statusText, truncated: false });
        onText(message.includes(feedback) ? revisedText : statusText);
        return { status: 'succeeded' };
      },
      async abort() {}, async close() {},
    };
  }, () => undefined);
  async function complete(start: Extract<WorkflowRunRequest, { type: 'workflow.run.start' }>) {
    const { id } = workflowRun(await core.handle(start));
    const waiting = await waitFor(core, id, 'waiting_approval');
    const [approval] = waiting.approvals;
    await core.handle({ type: 'workflow.approval.decide', approvalId: approval.id, expectedVersion: approval.version,
      requestId: randomUUID(), evidenceHash: approval.evidenceHash, decision: 'reject' });
    return await waitFor(core, id, 'succeeded');
  }
  function rework(run: WorkflowRun) {
    const source = run.activations.find(step => step.nodeId === 'read');
    assert.ok(source?.canRework && source.turnId);
    return { type: 'workflow.activation.rework', runId: run.id, activationId: source.id, expectedTurnId: source.turnId,
      expectedVersion: run.controlVersion, requestId: randomUUID(), feedback } as const;
  }
  try {
    const { grant, start } = await publishWorkflow(core, directory, local.endpoint);
    grantId = grant.id;
    const accepted = await complete(start);
    const untouched = await complete({ ...start, requestId: randomUUID() });
    const allowed = rework(accepted);
    const revoked = rework(untouched);
    await core.handle(allowed);
    const revised = await waitFor(core, accepted.id, 'waiting_approval');
    assert.equal(revised.approvals[0].supersededByReworkId, revised.rework?.id);
    const replacement = revised.activations.find(step => step.id === revised.rework?.replacementActivationId)!;
    assert.notEqual(replacement.turnId, allowed.expectedTurnId);
    assert.deepEqual(revised.approvals[1].evidence, { kind: 'agent_text', text: revisedText, turnId: replacement.turnId });
    assert.equal(local.calls.length, 3);

    await core.handle({ type: 'mcp.disable', toolId: grantId });
    assert.deepEqual(await core.handle(allowed), revised);
    await assert.rejects(core.handle(revoked), /MCP/);
    assert.deepEqual(await core.handle({ type: 'workflow.run.get', runId: untouched.id }), untouched);
    assert.equal(local.calls.length, 3);
  } finally { await core.close(); }
});
