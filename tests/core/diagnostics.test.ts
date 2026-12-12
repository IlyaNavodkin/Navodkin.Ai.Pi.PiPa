import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { isDesktopRequest, type Conversation, type Project, type Turn } from '../../packages/contracts';
import type { WorkspaceDiagnostics } from '../../packages/contracts/diagnostics';
import type { WorkflowGraph } from '../../packages/contracts/workflow';
import type { WorkflowRun } from '../../packages/contracts/workflow-run';
import { Core } from '../../packages/core/core';
import { Store } from '../../packages/core/store';
import type { PiInFlightResult, PiTurnResult } from '../../packages/pi-adapter/src';

const request = { type: 'workspace.diagnostics' } as const;
const emptyTurns = { queuedOrdinary: 0, queuedSupplemental: 0, running: 0, interrupted: 0 };
const emptyPi = { active: 0, idle: 0, retiring: 0 };
const emptyWorkflows = { running: 0, paused: 0, waitingApproval: 0 };

function fixture(t: TestContext): string {
  const tmp = realpathSync(tmpdir());
  const root = mkdtempSync(join(tmp, 'pi-pa-diagnostics-'));
  t.after(() => {
    const resolved = realpathSync(root);
    assert.equal(dirname(resolved), tmp);
    assert.ok(basename(resolved).startsWith('pi-pa-diagnostics-'));
    rmSync(resolved, { recursive: true, force: true, maxRetries: 3 });
  });
  return root;
}

async function diagnostics(core: Core): Promise<WorkspaceDiagnostics> {
  const value = await core.handle(request);
  assert.ok('schemaVersion' in value);
  return value;
}

async function observed(core: Core, match: (value: WorkspaceDiagnostics) => boolean): Promise<WorkspaceDiagnostics> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = await diagnostics(core);
    if (match(value)) return value;
    await setTimeout(10);
  }
  assert.fail('Expected diagnostics state was not observed');
}

test('diagnostics counts persisted input and live Pi states across concurrent chats', async (t) => {
  const profile = fixture(t);
  const tasks = new Map<string, ReturnType<typeof Promise.withResolvers<PiTurnResult>>>();
  const supplement = Promise.withResolvers<PiInFlightResult>();
  const releaseRetirement = Promise.withResolvers<void>();
  const opens: string[] = [];
  let heldRetirement: string | undefined;
  const core = new Core(profile, async ({ sessionDir }) => {
    const id = basename(sessionDir);
    const ownTasks = new Set<ReturnType<typeof Promise.withResolvers<PiTurnResult>>>();
    opens.push(id);
    return {
      prompt: (message, onText) => {
        onText('PRIVATE_RESPONSE_FIXTURE');
        const task = Promise.withResolvers<PiTurnResult>();
        tasks.set(message, task);
        ownTasks.add(task);
        return task.promise;
      },
      canSendInFlight: () => true,
      sendInFlight: () => supplement.promise,
      abort: async () => {},
      close: async () => {
        if (heldRetirement === id) await releaseRetirement.promise;
        for (const task of ownTasks) task.resolve({ status: 'cancelled' });
      },
    };
  }, () => {}, async () => [{ id: 'registry/model', name: 'Model', thinking: false }]);

  try {
    assert.ok(isDesktopRequest(request));
    const fresh = await diagnostics(core);
    const db = new DatabaseSync(join(profile, 'state.sqlite'), { readOnly: true });
    try { assert.equal(fresh.schemaVersion, db.prepare('PRAGMA user_version').get()?.user_version); }
    finally { db.close(); }
    assert.deepEqual(fresh, { schemaVersion: fresh.schemaVersion, projectCount: 0, conversationCount: 0,
      turnCounts: emptyTurns, pi: emptyPi, workflowCounts: emptyWorkflows });
    assert.deepEqual(opens, []);

    const project = await core.handle({ type: 'project.create', root: profile }) as Project;
    const a = await core.handle({ type: 'conversation.create', projectId: project.id }) as Conversation;
    const b = await core.handle({ type: 'conversation.create', projectId: project.id }) as Conversation;
    const send = (conversationId: string, message: string) => core.handle({ type: 'turn.send', conversationId, message, requestId: randomUUID() });
    const aFirst = await send(a.id, 'PRIVATE_PRIMARY_A') as Turn;
    await send(b.id, 'PRIVATE_PRIMARY_B');
    await observed(core, value => value.pi.active === 2);
    await send(a.id, 'PRIVATE_QUEUED_A');
    await core.handle({ type: 'turn.send', conversationId: a.id, requestId: randomUUID(), message: 'PRIVATE_SUPPLEMENT',
      targetTurnId: aFirst.id, inputMode: 'steer' });
    assert.deepEqual(await diagnostics(core), {
      schemaVersion: fresh.schemaVersion, projectCount: 1, conversationCount: 2,
      turnCounts: { ...emptyTurns, queuedOrdinary: 1, queuedSupplemental: 1, running: 2 }, pi: { ...emptyPi, active: 2 }, workflowCounts: emptyWorkflows,
    });
    assert.deepEqual(opens, [a.id, b.id]);

    tasks.get('PRIVATE_PRIMARY_B')!.resolve({ status: 'succeeded' });
    const withIdle = await observed(core, value => value.pi.idle === 1);
    assert.deepEqual(withIdle.pi, { active: 1, idle: 1, retiring: 0 });
    assert.equal(withIdle.turnCounts.running, 1);

    heldRetirement = b.id;
    const configuring = core.handle({ type: 'conversation.config', conversationId: b.id, expectedVersion: 0, model: 'registry/model', thinking: 'off' });
    void configuring.catch(() => undefined);
    assert.deepEqual((await observed(core, value => value.pi.retiring === 1)).pi, { active: 1, idle: 0, retiring: 1 });
    releaseRetirement.resolve();
    await configuring;

    supplement.resolve('delivered');
    tasks.get('PRIVATE_PRIMARY_A')!.resolve({ status: 'succeeded' });
    await observed(core, value => value.turnCounts.queuedOrdinary === 0 && value.turnCounts.queuedSupplemental === 0 && value.pi.active === 1);
    tasks.get('PRIVATE_QUEUED_A')!.reject(new Error('PRIVATE_TRANSPORT_ERROR'));
    const completed = await observed(core, value => value.turnCounts.interrupted === 1 && value.pi.active === 0 && value.pi.retiring === 0);
    assert.deepEqual(completed.turnCounts, { ...emptyTurns, interrupted: 1 });
    assert.deepEqual(completed.pi, emptyPi);
    assert.deepEqual(opens, [a.id, b.id]);
  } finally {
    releaseRetirement.resolve();
    supplement.resolve('rejected');
    await core.close();
  }

  await assert.rejects(core.handle(request), /закрывается/);
  const reopened = new Core(profile, async () => { assert.fail('Reading diagnostics started Pi'); }, () => {});
  try {
    assert.deepEqual((await diagnostics(reopened)).turnCounts, { ...emptyTurns, interrupted: 1 });
    assert.deepEqual((await diagnostics(reopened)).pi, emptyPi);
  } finally {
    await reopened.close();
  }
});

test('diagnostics counts workflow states without listing evidence or starting Pi for approval gates', async (t) => {
  const profile = fixture(t);
  const store = new Store(join(profile, 'state.sqlite'));
  const projectId = store.project(profile, 'SECRET_PROJECT').id;
  const id = randomUUID();
  const graph: WorkflowGraph = { name: 'PRIVATE_WORKFLOW', nodes: [
    { id: 'start', kind: 'start', label: 'Старт', position: { x: 0, y: 1 }, detail: '' },
    { id: 'gate', kind: 'approval', label: 'Решение', position: { x: 1, y: 1 }, detail: 'PRIVATE_QUESTION' },
    { id: 'end', kind: 'end', label: 'Финиш', position: { x: 2, y: 1 }, detail: '' },
  ], edges: [
    { id: 'first', source: 'start', target: 'gate', branch: 'next' },
    { id: 'approved', source: 'gate', target: 'end', branch: 'approve' },
    { id: 'rejected', source: 'gate', target: 'end', branch: 'reject' },
  ] };
  store.saveWorkflow(id, 0, graph);
  const revisionId = store.publishWorkflow(id, 1).revisions[0].id;
  const agentId = randomUUID();
  store.saveAgent(agentId, 0, { name: 'Проверяющий', description: '', avatar: 'grid', avatarTone: 'iris',
    model: 'default', thinking: 'default', instructions: '', piTools: [], mcpTools: [] });
  const pin = store.publishAgent(agentId, 1).revisions[0].id;
  const agentWorkflow = randomUUID();
  store.saveWorkflow(agentWorkflow, 0, {
    ...graph, nodes: graph.nodes.map(node => node.kind === 'approval' ? { ...node, kind: 'agent', agentRevisionId: pin } : node),
    edges: [graph.edges[0], { ...graph.edges[1], branch: 'next' }],
  });
  const agentRevisionId = store.publishWorkflow(agentWorkflow, 1).revisions[0].id;
  store.close();
  const finish = Promise.withResolvers<void>();
  let opened = 0;
  const core = new Core(profile, async () => {
    opened++;
    return {
      prompt: async (_message, onText) => { await finish.promise; onText('PRIVATE_RESPONSE'); return { status: 'succeeded' }; },
      abort: async () => {}, close: async () => { finish.resolve(); },
    };
  }, () => {});
  try {
    const start = () => core.handle({ type: 'workflow.run.start', requestId: randomUUID(), projectId, revisionId, input: 'PRIVATE_INPUT' });
    const first = await start() as WorkflowRun;
    const second = await start() as WorkflowRun;
    await core.handle({ type: 'workflow.run.control', runId: second.id, action: 'pause', requestId: randomUUID(), expectedVersion: second.controlVersion });
    assert.deepEqual((await diagnostics(core)).workflowCounts, { running: 0, paused: 1, waitingApproval: 1 });
    assert.equal(opened, 0);
    await core.handle({ type: 'workflow.run.start', requestId: randomUUID(), projectId, revisionId: agentRevisionId, input: 'PRIVATE_INPUT' });
    const active = await observed(core, value => value.pi.active === 1);
    assert.deepEqual(active.workflowCounts, { running: 1, paused: 1, waitingApproval: 1 });
    assert.equal(opened, 1);
    finish.resolve();
    await observed(core, value => value.workflowCounts.running === 0 && value.pi.active === 0 && value.pi.retiring === 0);
    await core.handle({ type: 'workflow.run.control', runId: first.id, action: 'cancel', requestId: randomUUID(), expectedVersion: first.controlVersion });
    const counts = await diagnostics(core);
    assert.deepEqual(counts.workflowCounts, { running: 0, paused: 1, waitingApproval: 0 });
    assert.deepEqual(counts.pi, emptyPi);
    assert.doesNotMatch(JSON.stringify(counts), /PRIVATE_|SECRET_/);
  } finally {
    finish.resolve();
    await core.close();
  }
});
