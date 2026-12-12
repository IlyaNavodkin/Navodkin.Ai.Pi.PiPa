import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { isDesktopRequest, type AgentSettings, type DesktopValue } from '../../packages/contracts';
import type { ResultFormat, WorkflowGraph, WorkflowNode } from '../../packages/contracts/workflow';
import { MAX_WORKFLOW_ACTIVATION_ATTEMPTS, type WorkflowApproval, type WorkflowRun, type WorkflowRunStatus } from '../../packages/contracts/workflow-run';
import { Core } from '../../packages/core/core';
import { Store } from '../../packages/core/store';

const pinned: AgentSettings = {
  name: 'Проверяющий', description: '', avatar: 'grid', avatarTone: 'iris', model: 'default', thinking: 'default',
  instructions: 'Закреплённая первая ревизия.', piTools: ['read'], mcpTools: [],
};

function fixture(t: TestContext): string {
  const tmp = realpathSync(tmpdir());
  const root = mkdtempSync(join(tmp, 'pi-pa-retry-'));
  t.after(() => {
    const resolved = realpathSync(root);
    assert.equal(dirname(resolved), tmp);
    assert.ok(basename(resolved).startsWith('pi-pa-retry-'));
    rmSync(resolved, { recursive: true, force: true, maxRetries: 3 });
  });
  return root;
}

function seed(store: Store, profile: string, format: ResultFormat = 'text', requirePermission = false) {
  const projectId = store.project(profile, 'Тест').id;
  const agentId = randomUUID();
  store.saveAgent(agentId, 0, pinned);
  const agentRevisionId = store.publishAgent(agentId, 1).revisions[0].id;
  const node = (id: string, kind: WorkflowNode['kind'], detail = ''): WorkflowNode => ({ id, kind, label: id, position: { x: 0, y: 1 }, detail });
  const nodes = [node('start', 'start'), { ...node('agent', 'agent', 'Проверь данные.'), agentRevisionId, resultFormat: format },
    node('review', 'approval', 'Принять проверку?'), node('end', 'end')];
  const graph: WorkflowGraph = { name: 'Проверка', nodes, edges: [
    { id: 'a', source: 'start', target: requirePermission ? 'permission' : 'agent', branch: 'next' },
    { id: 'b', source: 'agent', target: 'review', branch: 'next' },
    { id: 'c', source: 'review', target: 'end', branch: 'approve' },
    { id: 'd', source: 'review', target: 'end', branch: 'reject' },
  ] };
  if (requirePermission) {
    graph.nodes.push(node('permission', 'approval', 'Начать проверку?'));
    graph.edges.push({ id: 'e', source: 'permission', target: 'agent', branch: 'approve' },
      { id: 'f', source: 'permission', target: 'end', branch: 'reject' });
  }
  const id = randomUUID();
  store.saveWorkflow(id, 0, graph);
  const revisionId = store.publishWorkflow(id, 1).revisions[0].id;
  return { agentId, request: { type: 'workflow.run.start', projectId, revisionId, requestId: randomUUID(), input: 'Проверить example.ts' } as const };
}

function run(value: DesktopValue): WorkflowRun {
  assert.ok('activations' in value);
  return value;
}

function agentStep(value: WorkflowRun) {
  const step = value.activations.find(item => item.kind === 'agent');
  assert.ok(step);
  return step;
}

function retry(value: WorkflowRun) {
  const step = agentStep(value);
  return { type: 'workflow.activation.retry', runId: value.id, activationId: step.id,
    requestId: randomUUID(), expectedAttempt: step.attempts?.at(-1)?.number ?? 0 } as const;
}

function approve(approval: WorkflowApproval) {
  return { type: 'workflow.approval.decide', approvalId: approval.id, expectedVersion: approval.version,
    evidenceHash: approval.evidenceHash, requestId: randomUUID(), decision: 'approve' } as const;
}

async function waitFor(core: Core, id: string, status: WorkflowRunStatus): Promise<WorkflowRun> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const current = run(await core.handle({ type: 'workflow.run.get', runId: id }));
    if (current.status === status) return current;
    await setTimeout(10);
  }
  assert.fail(`Workflow ${id} did not reach ${status}`);
}

test('agent handoff uses the corrected output on retry and rework and leaves old revisions unchanged', async t => {
  const profile = fixture(t);
  const store = new Store(join(profile, 'state.sqlite'));
  const { request } = seed(store, profile, 'json');
  const { workflowId, graph } = store.workflowRevision(request.revisionId);
  const writer = graph.nodes[1];
  const editor: WorkflowNode = { ...writer, id: 'editor', label: 'Editor', detail: 'EDIT', resultFormat: 'text' };
  graph.nodes.push(editor);
  graph.edges[1].target = editor.id;
  graph.edges.push({ id: 'after-editor', source: editor.id, branch: 'next', target: 'review' });
  store.saveWorkflow(workflowId, 1, graph);
  const legacy = store.publishWorkflow(workflowId, 2).revisions[1];
  editor.previousAgentOutput = true;
  store.saveWorkflow(workflowId, 2, graph);
  const revision = store.publishWorkflow(workflowId, 3).revisions[2];
  store.close();
  const messages: string[] = [];
  const core = new Core(profile, async () => ({
    prompt: async (message, onText) => {
      messages.push(message);
      if (messages.length === 2) return { status: 'failed', error: 'known failure' };
      onText(message.startsWith('EDIT') ? 'edited' : messages.length === 1 ? 'INVALID_RAW' : '{"text":"legacy_data"}');
      return { status: 'succeeded' };
    },
    abort: async () => {}, close: async () => {},
  }), () => {});
  try {
    const initial = run(await core.handle({ ...request, revisionId: revision.id }));
    const rejected = await waitFor(core, initial.id, 'failed');
    const source = agentStep(rejected);
    assert.ok(source.resultRecovery);
    await core.handle({ type: 'workflow.activation.correctResult', body: '{"text":"ACCEPTED_DRAFT"}', runId: initial.id,
      activationId: source.id, expectedTurnId: source.resultRecovery.turnId, expectedVersion: rejected.controlVersion,
      evidenceHash: source.resultRecovery.evidenceHash, requestId: randomUUID() });
    const failed = await waitFor(core, initial.id, 'failed');
    const second = failed.activations.find(step => step.nodeId === 'editor');
    assert.ok(second?.canRetry);
    await core.handle({ type: 'workflow.activation.retry', runId: initial.id, activationId: second.id,
      expectedAttempt: 1, requestId: randomUUID() });
    const waiting = await waitFor(core, initial.id, 'waiting_approval');
    await core.handle(approve(waiting.approvals[0]));
    const done = await waitFor(core, initial.id, 'succeeded');
    const accepted = done.activations.find(step => step.nodeId === 'editor');
    assert.ok(accepted?.canRework && accepted.turnId);
    await core.handle({ type: 'workflow.activation.rework', runId: initial.id, activationId: accepted.id,
      expectedTurnId: accepted.turnId, expectedVersion: done.controlVersion, requestId: randomUUID(), feedback: 'REWORK' });
    const revised = await waitFor(core, initial.id, 'waiting_approval');
    const replacement = revised.activations.find(step => step.id === revised.rework?.replacementActivationId);
    assert.ok(replacement?.turnId);
    const inspect = { type: 'workflow.attempt.input', runId: initial.id, activationId: replacement.id, turnId: replacement.turnId } as const;
    assert.ok(isDesktopRequest(inspect));
    assert.ok(!isDesktopRequest({ ...inspect, projectId: 'foreign' }));
    assert.ok(!isDesktopRequest({ ...inspect, turnId: '' }));
    await assert.rejects(core.handle({ ...inspect, runId: randomUUID() }), /Попытка/);
    await assert.rejects(core.handle({ ...inspect, turnId: accepted.turnId }), /Попытка/);
    const input = await core.handle(inspect);
    assert.ok('kind' in input && input.kind === 'workflow_attempt_input');
    assert.equal(input.message, messages[3]);
    assert.deepEqual(input.sources?.map(s => [s.kind, s.turnId, s.corrected, s.text]), [
      ['previous',source.turnId,true,'{"text":"ACCEPTED_DRAFT"}'], ['rework',accepted.turnId,false,'edited']
    ]);
    for (const attempt of accepted.attempts!) {
      const first: DesktopValue = await core.handle({ ...inspect, activationId: accepted.id, turnId: attempt.turnId });
      assert.ok('kind' in first && first.kind === 'workflow_attempt_input');
      assert.equal(first.message, messages[attempt.number]);
      assert.equal(first.sources?.[0]?.turnId, source.turnId);
      assert.equal(first.sources?.[0]?.corrected, true);
    }
    assert.equal(messages.length, 4);
    for (const message of messages.slice(1)) {
      assert.match(message, /ACCEPTED_DRAFT/);
      assert.doesNotMatch(message, /INVALID_RAW/);
    }
    assert.equal(messages[1], messages[2]);
    assert.match(messages[3], /REWORK/);
    const old = run(await core.handle({ ...request, requestId: randomUUID(), revisionId: legacy.id }));
    await waitFor(core, old.id, 'waiting_approval');
    assert.equal(messages.length, 6);
    assert.doesNotMatch(messages[5], /legacy_data|ACCEPTED_DRAFT/);
  } finally { await core.close(); }
});

test('retry preserves the activation and prior approvals while pinning and deduplicating the new attempt', async (t) => {
  const profile = fixture(t);
  const store = new Store(join(profile, 'state.sqlite'));
  const { agentId, request } = seed(store, profile, 'text', true);
  store.saveAgent(agentId, 1, { ...pinned, instructions: 'Новая инструкция.' });
  store.publishAgent(agentId, 2);
  store.close();
  const releaseRetry = Promise.withResolvers<void>();
  let opened = 0;
  const core = new Core(profile, async ({ agent }) => {
    const attempt = ++opened;
    assert.equal(agent?.instructions, pinned.instructions);
    return {
      prompt: async (_message, onText) => {
        if (attempt === 1) {
          onText('Текст первой попытки.');
          return { status: 'failed', error: 'Подтверждённая ошибка Pi.' };
        }
        assert.equal(attempt, 2);
        await releaseRetry.promise;
        onText('Принятый результат второй попытки.');
        return { status: 'succeeded' };
      },
      abort: async () => {}, close: async () => {},
    };
  }, () => {});
  let completed: WorkflowRun;
  let retried: ReturnType<typeof retry>;
  try {
    const initial = run(await core.handle(request));
    await core.handle(approve(initial.approvals[0]));
    const failed = await waitFor(core, initial.id, 'failed');
    const previous = agentStep(failed);
    assert.equal(previous.canRetry, true);
    assert.equal(previous.attempts?.[0].status, 'failed');
    assert.equal(previous.attempts?.[0].error, 'Подтверждённая ошибка Pi.');
    assert.equal(failed.approvals[0].status, 'approved');

    retried = retry(failed);
    assert.ok(isDesktopRequest(retried));
    const [accepted, replayed] = await Promise.all([core.handle(retried), core.handle(retried)]);
    assert.equal(agentStep(run(accepted)).attempts?.[1].turnId, agentStep(run(replayed)).attempts?.[1].turnId);
    await assert.rejects(core.handle({ ...retried, expectedAttempt: 2 }), /requestId/);
    await assert.rejects(core.handle({ type: 'workflow.run.control', runId: failed.id, expectedVersion: failed.controlVersion,
      requestId: randomUUID(), action: 'cancel' }), /изменилось/);
    releaseRetry.resolve();
    completed = await waitFor(core, initial.id, 'waiting_approval');
    const current = agentStep(completed);
    assert.equal(opened, 2);
    assert.equal(current.id, previous.id);
    assert.deepEqual(completed.activations.map(item => item.nodeId), ['start', 'permission', 'agent', 'review']);
    assert.deepEqual(current.attempts?.[0], previous.attempts?.[0]);
    assert.equal(current.attempts?.[1].status, 'succeeded');
    assert.notEqual(current.turnId, previous.turnId);
    assert.notEqual(current.conversationId, previous.conversationId);
    assert.deepEqual(completed.approvals[0], failed.approvals[0]);
    assert.deepEqual(completed.approvals[1].evidence, { kind: 'agent_text', text: 'Принятый результат второй попытки.', turnId: current.turnId });
    const oldChat = await core.handle({ type: 'snapshot', conversationId: previous.conversationId });
    assert.ok('turns' in oldChat);
    assert.equal(oldChat.turns[0].text, 'Текст первой попытки.');
  } finally {
    releaseRetry.resolve();
    await core.close();
  }

  const reopened = new Core(profile, async () => { assert.fail('A replay spawned Pi'); }, () => {});
  try {
    assert.deepEqual(await reopened.handle(retried), completed);
    assert.equal(run(await reopened.handle(approve(completed.approvals[1]))).status, 'succeeded');
  } finally { await reopened.close(); }
});

test('retry is bounded and rejects a stale attempt number with a new request ID', async (t) => {
  const profile = fixture(t);
  const store = new Store(join(profile, 'state.sqlite'));
  const { request } = seed(store, profile);
  store.close();
  let prompts = 0;
  const core = new Core(profile, async () => ({
    prompt: async () => { prompts++; return { status: 'failed', error: 'Подтверждённая ошибка.' }; },
    abort: async () => {}, close: async () => {},
  }), () => {});
  try {
    const initial = run(await core.handle(request));
    let failed = await waitFor(core, initial.id, 'failed');
    for (let attempt = 1; attempt < MAX_WORKFLOW_ACTIVATION_ATTEMPTS; attempt++) {
      const decision = retry(failed);
      assert.equal(decision.expectedAttempt, attempt);
      await core.handle(decision);
      failed = await waitFor(core, initial.id, 'failed');
      await assert.rejects(core.handle({ ...decision, requestId: randomUUID() }), /Попытка шага изменилась/);
    }
    assert.equal(agentStep(failed).attempts?.length, MAX_WORKFLOW_ACTIVATION_ATTEMPTS);
    assert.equal(agentStep(failed).canRetry, undefined);
    await assert.rejects(core.handle(retry(failed)), /лимит попыток/);
    assert.equal(prompts, MAX_WORKFLOW_ACTIVATION_ATTEMPTS);
  } finally { await core.close(); }
});

test('cancelled, unknown, and invalid structured outcomes never authorize retry', async (t) => {
  for (const outcome of ['cancelled', 'unknown', 'invalid', 'fenced'] as const) {
    const profile = fixture(t);
    const store = new Store(join(profile, 'state.sqlite'));
    const { request } = seed(store, profile, outcome === 'invalid' ? 'json' : 'text');
    store.close();
    let calls = 0;
    const core = new Core(profile, async () => ({
      prompt: async (_message, onText) => {
        calls++;
        if (outcome === 'unknown') throw new Error('RPC disconnected');
        if (outcome === 'cancelled') return { status: 'cancelled' };
        if (outcome === 'fenced') return { status: 'failed', error: 'Ошибка Pi.' };
        onText('invalid json');
        return { status: 'succeeded' };
      },
      abort: async () => {}, close: async () => { if (outcome === 'fenced') throw new Error('Process still alive'); },
    }), () => {});
    try {
      const initial = run(await core.handle(request));
      const status = outcome === 'unknown' || outcome === 'fenced' ? 'interrupted' : outcome === 'invalid' ? 'failed' : 'cancelled';
      const final = await waitFor(core, initial.id, status);
      assert.equal(agentStep(final).canRetry, undefined);
      await assert.rejects(core.handle(retry(final)), /повтор недоступен/);
      assert.equal(calls, 1);
    } finally { await core.close(); }
  }
});

test('retry queues behind active workflow work and later starts the reserved attempt once', async (t) => {
  const profile = fixture(t);
  const store = new Store(join(profile, 'state.sqlite'));
  const { request } = seed(store, profile);
  store.close();
  const release = Promise.withResolvers<void>();
  let opened = 0;
  const core = new Core(profile, async () => ({
    prompt: async (message, onText) => {
      const number = ++opened;
      if (number === 1) return { status: 'failed', error: 'Подтверждённая ошибка.' };
      if (message.includes('Занятый запуск')) await release.promise;
      onText('Ответ.');
      return { status: 'succeeded' };
    },
    abort: async () => {}, close: async () => {},
  }), () => {});
  try {
    const first = run(await core.handle(request));
    const failed = await waitFor(core, first.id, 'failed');
    const other = run(await core.handle({ ...request, requestId: randomUUID(), input: 'Занятый запуск' }));
    const control = retry(failed);
    const parked = run(await core.handle(control));
    assert.equal(parked.status, 'queued');
    assert.equal(agentStep(parked).status, 'queued');
    assert.equal(agentStep(parked).attempts?.[1].status, 'queued');
    assert.deepEqual(await core.handle(control), parked);
    assert.equal(opened, 2);
    release.resolve();
    await waitFor(core, other.id, 'waiting_approval');
    const done = await waitFor(core, first.id, 'waiting_approval');
    assert.equal(opened, 3);
    assert.equal(agentStep(done).turnId, agentStep(parked).turnId);
  } finally {
    release.resolve();
    await core.close();
  }
});

test('recovery resumes an unclaimed retry but never repeats its dispatched unknown attempt', async (t) => {
  for (const dispatched of [false, true]) {
    const profile = fixture(t);
    const store = new Store(join(profile, 'state.sqlite'));
    const { request } = seed(store, profile);
    const id = store.workflowRuns.start(request);
    const original = store.workflowRuns.advance(id, () => false)?.event;
    assert.ok(original);
    store.state(original.turn.id, 'failed', 'Исходная ошибка.');
    store.workflowRuns.advance(id, () => false);
    const command = retry(store.workflowRuns.get(id));
    const retried = store.workflowRuns.retry(command);
    assert.ok(retried);
    if (dispatched) {
      store.workflowRuns.advance(id, () => false);
      store.state(retried.turn.id, 'running');
      store.intent(retried.turn.id);
    }
    store.close();

    let prompts = 0;
    const core = new Core(profile, async () => ({
      prompt: async (_message, onText) => { prompts++; onText('Текст.'); return { status: 'succeeded' }; },
      abort: async () => {}, close: async () => {},
    }), () => {});
    try {
      const recovered = await waitFor(core, id, dispatched ? 'interrupted' : 'waiting_approval');
      assert.equal(agentStep(recovered).turnId, retried.turn.id);
      assert.equal(agentStep(recovered).attempts?.[0].turnId, original.turn.id);
      assert.equal(prompts, dispatched ? 0 : 1);
      assert.deepEqual(await core.handle(command), recovered);
    } finally { await core.close(); }
  }
});
