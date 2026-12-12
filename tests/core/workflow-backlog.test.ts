import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import type { DesktopValue } from '../../packages/contracts';
import type { WorkflowGraph, WorkflowNode } from '../../packages/contracts/workflow';
import type { WorkflowRun, WorkflowRunRequest, WorkflowRunStatus } from '../../packages/contracts/workflow-run';
import { Core } from '../../packages/core/core';
import { Store } from '../../packages/core/store';
import type { WorkflowCheckOutcome, WorkflowCheckRunner } from '../../packages/core/workflow-check-runner';
import type { PiTurnResult } from '../../packages/pi-adapter/src';

type Start = Extract<WorkflowRunRequest, { type: 'workflow.run.start' }>;
type Gate<T> = ReturnType<typeof Promise.withResolvers<T>>;

const ordinaryMessage = 'Обычный чат при занятой очереди';
const ordinaryReply = 'Чат завершил независимый запрос.';
const executable = 'C:\\fixture\\check.exe';
const sha256 = 'a'.repeat(64);

function fixture(t: TestContext): string {
  const tmp = realpathSync(tmpdir());
  const profile = mkdtempSync(join(tmp, 'pi-pa-workflow-backlog-'));
  t.after(() => {
    const resolved = realpathSync(profile);
    assert.equal(dirname(resolved), tmp);
    assert.ok(basename(resolved).startsWith('pi-pa-workflow-backlog-'));
    rmSync(resolved, { recursive: true, force: true, maxRetries: 3 });
  });
  return profile;
}

function publishGraph(store: Store, name: string, work: WorkflowNode): string {
  const graph: WorkflowGraph = {
    name,
    nodes: [
      { id: 'start', kind: 'start', label: 'Начало', position: { x: 0, y: 0 }, detail: '' },
      work,
      { id: 'approve', kind: 'approval', label: 'Подтверждение', position: { x: 2, y: 0 }, detail: 'Принять результат?' },
      { id: 'accepted', kind: 'end', label: 'Принято', position: { x: 3, y: 0 }, detail: '' },
      { id: 'declined', kind: 'end', label: 'Отклонено', position: { x: 3, y: 1 }, detail: '' },
    ],
    edges: [
      { id: 'begin', source: 'start', target: work.id, branch: 'next' },
      ...(work.kind === 'check' ? [
        { id: 'pass', source: work.id, target: 'approve', branch: 'pass' as const },
        { id: 'fail', source: work.id, target: 'declined', branch: 'fail' as const },
        { id: 'block', source: work.id, target: 'declined', branch: 'block' as const },
      ] : [{ id: 'next', source: work.id, target: 'approve', branch: 'next' as const }]),
      { id: 'accept', source: 'approve', target: 'accepted', branch: 'approve' },
      { id: 'decline', source: 'approve', target: 'declined', branch: 'reject' },
    ],
  };
  const id = randomUUID();
  store.saveWorkflow(id, 0, graph);
  return store.publishWorkflow(id, 1).revisions[0].id;
}

function seed(profile: string, checkNames: string[]) {
  const store = new Store(join(profile, 'state.sqlite'));
  try {
    const project = store.project(profile, 'Очередь проверок');
    const agentId = randomUUID();
    store.saveAgent(agentId, 0, {
      name: 'Проверяющий', description: '', avatar: 'grid', avatarTone: 'iris', model: 'default', thinking: 'default',
      instructions: '', piTools: ['read'], mcpTools: [],
    });
    const agent = store.publishAgent(agentId, 1).revisions[0];
    const agentRevision = publishGraph(store, 'Проверка агентом', {
      id: 'agent', kind: 'agent', label: 'Агент', detail: 'Проверь переданные данные.', agentRevisionId: agent.id, position: { x: 1, y: 0 },
    });
    const checks = new Map(checkNames.map(name => [name, publishGraph(store, name, {
      id: 'check', kind: 'check', label: name, detail: '', position: { x: 1, y: 0 },
      executableCheck: { executable, args: [name], timeoutMs: 1200 },
    })]));
    return { project, agentRevision, checks };
  } finally { store.close(); }
}

function run(value: DesktopValue): WorkflowRun {
  assert.ok('activations' in value);
  return value;
}

async function until<T>(read: () => T | Promise<T>, matches: (value: T) => boolean, message: string): Promise<T> {
  const deadline = performance.now() + 5_000;
  do {
    const value = await read();
    if (matches(value)) return value;
    await setTimeout(5);
  } while (performance.now() < deadline);
  assert.fail(message);
}

function expectStatus(core: Core, target: WorkflowRun, status: WorkflowRunStatus): Promise<WorkflowRun> {
  return until(async () => run(await core.handle({ type: 'workflow.run.get', runId: target.id })),
    value => value.status === status, 'Workflow "' + target.input + '" did not reach ' + status);
}

test('mixed workflow backlog starts oldest eligible jobs once while chats and diagnostics keep progressing', async t => {
  const profile = fixture(t);
  const checkNames = ['check-first', 'check-held', 'check-oldest', 'check-cancelled', 'check-later', 'check-newest'];
  const { project, agentRevision, checks } = seed(profile, checkNames);
  const agentsStarted: string[] = [];
  const checksStarted: string[] = [];
  const agentGates = new Map<string, Gate<PiTurnResult>>();
  const checkGates = new Map<string, Gate<WorkflowCheckOutcome>>();
  let firstRetiring = false;
  const firstRetired = Promise.withResolvers<void>();
  const checkRunner: WorkflowCheckRunner = {
    prepare: async (cwd, spec) => ({ ...spec, cwd, sha256 }),
    run: async ({ args }, signal) => {
      const [name] = args;
      assert.equal(checkGates.has(name), false, 'Check ' + name + ' was dispatched twice');
      checksStarted.push(name);
      const gate = Promise.withResolvers<WorkflowCheckOutcome>();
      checkGates.set(name, gate);
      const cancel = () => gate.resolve({ kind: 'unknown', reason: 'cancelled' });
      if (signal?.aborted) cancel();
      else signal?.addEventListener('abort', cancel, { once: true });
      try { return await gate.promise; }
      finally { signal?.removeEventListener('abort', cancel); }
    },
  };
  const core = new Core(profile, async ({ scope }) => {
    let activeName: string | undefined;
    return {
      prompt: async (message, emit) => {
        if (scope === 'chat') {
          assert.equal(message, ordinaryMessage);
          emit(ordinaryReply);
          return { status: 'succeeded' };
        }
        assert.equal(scope, 'workflow');
        activeName = message.match(/agent-[a-z]+$/u)?.[0];
        assert.ok(activeName);
        assert.equal(agentGates.has(activeName), false, 'Agent ' + activeName + ' was dispatched twice');
        agentsStarted.push(activeName);
        const gate = Promise.withResolvers<PiTurnResult>();
        agentGates.set(activeName, gate);
        emit('Ответ ' + activeName + '.');
        return gate.promise;
      },
      abort: async () => { if (activeName) agentGates.get(activeName)?.resolve({ status: 'cancelled' }); },
      close: async () => {
        if (activeName === 'agent-first') {
          firstRetiring = true;
          await firstRetired.promise;
        }
      },
    };
  }, () => {}, undefined, undefined, undefined, undefined, checkRunner);

  const starts = new Map<string, Start>();
  async function start(input: string, revisionId = agentRevision): Promise<WorkflowRun> {
    const request: Start = { type: 'workflow.run.start', projectId: project.id, revisionId, requestId: randomUUID(), input };
    if (checks.has(input)) {
      const preview = await core.handle({ type: 'workflow.run.prepareChecks', projectId: project.id, revisionId });
      assert.ok('kind' in preview && preview.kind === 'workflow_check_preview' && preview.checkApprovalId);
      request.checkApprovalId = preview.checkApprovalId;
    }
    starts.set(input, request);
    return run(await core.handle(request));
  }
  const startCheck = (input: string) => {
    const revision = checks.get(input);
    assert.ok(revision);
    return start(input, revision);
  };
  const cancel = (target: WorkflowRun) => core.handle({
    type: 'workflow.run.control', runId: target.id, requestId: randomUUID(), expectedVersion: target.controlVersion, action: 'cancel',
  });
  const admitAgent = (name: string) => until(() => agentGates.get(name), Boolean, 'Waiting agent ' + name + ' never started');
  const admitCheck = (name: string) => until(() => checkGates.get(name), Boolean, 'Waiting check ' + name + ' never started');
  const finishAgent = (name: string) => {
    const gate = agentGates.get(name);
    assert.ok(gate);
    gate.resolve({ status: 'succeeded' });
  };
  const finishCheck = (name: string) => {
    const gate = checkGates.get(name);
    assert.ok(gate);
    gate.resolve({ kind: 'exited', exitCode: 0 });
  };

  const terminal: WorkflowRun[] = [];
  try {
    const agentFirst = await start('agent-first');
    await admitAgent('agent-first');
    const checkFirst = await startCheck('check-first');
    const checkHeld = await startCheck('check-held');
    assert.deepEqual(checksStarted, ['check-first', 'check-held']);

    const agentOldest = await start('agent-oldest');
    const agentCancelled = await start('agent-cancelled');
    const checkOldest = await startCheck('check-oldest');
    const checkCancelled = await startCheck('check-cancelled');
    const checkLater = await startCheck('check-later');
    for (const waiting of [agentOldest, agentCancelled, checkOldest, checkCancelled, checkLater]) {
      assert.equal(waiting.status, 'queued');
    }
    assert.deepEqual(agentsStarted, ['agent-first']);
    assert.deepEqual(checksStarted, ['check-first', 'check-held']);

    const began = performance.now();
    const diagnostics = await core.handle({ type: 'workspace.diagnostics' });
    const diagnosticsMs = performance.now() - began;
    assert.ok('workflowCounts' in diagnostics);
    assert.deepEqual(diagnostics.workflowCounts, { running: 3, paused: 0, waitingApproval: 0 });
    assert.equal(diagnostics.pi.active, 1);
    const ordinary = await core.handle({ type: 'conversation.create', projectId: project.id });
    assert.ok('id' in ordinary);
    const chatBegan = performance.now();
    await core.handle({ type: 'turn.send', requestId: randomUUID(), conversationId: ordinary.id, message: ordinaryMessage });
    const snapshot = await until(() => core.handle({ type: 'snapshot', conversationId: ordinary.id }),
      value => 'turns' in value && value.turns.some(item => item.status === 'succeeded'), 'Ordinary chat blocked by the workflow backlog');
    assert.ok('turns' in snapshot);
    assert.equal(snapshot.turns.length, 1);
    assert.equal(snapshot.turns[0].text, ordinaryReply);
    const chatMs = performance.now() - chatBegan;
    t.diagnostic('Observed with all workflow slots held: diagnostics ' + diagnosticsMs.toFixed(2) + ' ms, ordinary chat ' + chatMs.toFixed(2) + ' ms.');
    assert.deepEqual(agentsStarted, ['agent-first']);
    assert.deepEqual(checksStarted, ['check-first', 'check-held']);

    await cancel(agentCancelled);
    await cancel(checkCancelled);
    terminal.push(await expectStatus(core, agentCancelled, 'cancelled'), await expectStatus(core, checkCancelled, 'cancelled'));
    finishAgent('agent-first');
    await until(() => firstRetiring, Boolean, 'First workflow agent did not enter retirement');
    const agentLater = await start('agent-later');
    assert.equal(agentLater.status, 'queued');
    assert.deepEqual(agentsStarted, ['agent-first']);
    firstRetired.resolve();
    const parkedAgent = await expectStatus(core, agentFirst, 'waiting_approval');
    assert.equal(parkedAgent.approvals[0]?.status, 'pending');
    await admitAgent('agent-oldest');
    assert.deepEqual(agentsStarted, ['agent-first', 'agent-oldest']);

    finishCheck('check-first');
    const parkedCheck = await expectStatus(core, checkFirst, 'waiting_approval');
    assert.equal(parkedCheck.approvals[0]?.status, 'pending');
    await admitCheck('check-oldest');
    assert.deepEqual(checksStarted, ['check-first', 'check-held', 'check-oldest']);
    const checkNewest = await startCheck('check-newest');
    assert.equal(checkNewest.status, 'queued');
    await cancel(checkHeld);
    const interrupted = await expectStatus(core, checkHeld, 'interrupted');
    assert.deepEqual(interrupted.activations.at(-1)?.checkExecution, { status: 'unknown', reason: 'cancelled' });
    terminal.push(interrupted);
    await admitCheck('check-later');
    assert.deepEqual(checksStarted, ['check-first', 'check-held', 'check-oldest', 'check-later']);

    finishAgent('agent-oldest');
    await expectStatus(core, agentOldest, 'waiting_approval');
    await admitAgent('agent-later');
    finishAgent('agent-later');
    await expectStatus(core, agentLater, 'waiting_approval');
    finishCheck('check-oldest');
    await expectStatus(core, checkOldest, 'waiting_approval');
    await admitCheck('check-newest');
    finishCheck('check-later');
    finishCheck('check-newest');
    await expectStatus(core, checkLater, 'waiting_approval');
    await expectStatus(core, checkNewest, 'waiting_approval');
    assert.deepEqual(agentsStarted, ['agent-first', 'agent-oldest', 'agent-later']);
    assert.deepEqual(checksStarted, ['check-first', 'check-held', 'check-oldest', 'check-later', 'check-newest']);
  } finally {
    firstRetired.resolve();
    for (const gate of agentGates.values()) gate.resolve({ status: 'cancelled' });
    await core.close();
  }

  let reopenedDispatches = 0;
  const reopened = new Core(profile, async () => {
    reopenedDispatches++;
    throw new Error('Terminal or waiting approval work was replayed');
  }, () => {}, undefined, undefined, undefined, undefined, {
    ...checkRunner,
    run: async () => { reopenedDispatches++; return { kind: 'unknown', reason: 'lost' }; },
  });
  try {
    for (const previous of terminal) {
      const request = starts.get(previous.input);
      assert.ok(request);
      assert.deepEqual(run(await reopened.handle(request)), previous);
    }
    const approvals = await reopened.handle({ type: 'workflow.approval.list', projectId: project.id });
    assert.ok('approvals' in approvals);
    assert.equal(approvals.approvals.length, 7);
    assert.equal(reopenedDispatches, 0);
  } finally { await reopened.close(); }
});
