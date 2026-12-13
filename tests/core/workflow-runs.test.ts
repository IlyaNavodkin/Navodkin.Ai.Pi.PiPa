import assert from 'node:assert/strict';
import { dropChatGroupSchema } from './chat-group-migration-fixture';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { ASK_HUMAN_CAPABILITY, BROWSER_INPUT_CAPABILITY, BROWSER_NAVIGATION_CAPABILITY, BROWSER_TOOL_CAPABILITY,
  isDesktopRequest, type AgentSettings, type DesktopValue } from '../../packages/contracts';
import type { WorkflowGraph } from '../../packages/contracts/workflow';
import type { WorkflowRun, WorkflowRunRequest, WorkflowRunStatus } from '../../packages/contracts/workflow-run';
import { Core } from '../../packages/core/core';
import { Store } from '../../packages/core/store';
import type { PiSession } from '../../packages/pi-adapter/src';

const agent: AgentSettings = {
  name: 'Проверяющий', description: '', avatar: 'grid', avatarTone: 'iris', model: 'default', thinking: 'default',
  instructions: 'Закреплённые инструкции первого выпуска.', piTools: ['read'], mcpTools: [],
};

function fixture(t: TestContext): string {
  const tmp = realpathSync(tmpdir());
  const root = mkdtempSync(join(tmp, 'pi-pa-runs-'));
  t.after(() => {
    const resolved = realpathSync(root);
    assert.equal(dirname(resolved), tmp);
    assert.ok(basename(resolved).startsWith('pi-pa-runs-'));
    rmSync(resolved, { recursive: true, force: true, maxRetries: 3 });
  });
  return root;
}

function seed(store: Store, projectRoot: string, settings = agent) {
  const project = store.project(projectRoot, 'Проект');
  const agentId = randomUUID();
  store.saveAgent(agentId, 0, settings);
  const revision = store.publishAgent(agentId, 1).revisions[0];
  const graph: WorkflowGraph = {
    name: 'Ревью', nodes: [
      { id: 'start', kind: 'start', label: 'Старт', position: { x: 0, y: 1 }, detail: '' },
      { id: 'agent', kind: 'agent', label: 'Проверка', position: { x: 10, y: 1 }, detail: 'Проверь изменения.', agentRevisionId: revision.id, resultFormat: 'text' },
      { id: 'approval', kind: 'approval', label: 'Подтверждение', position: { x: 20, y: 1 }, detail: 'Принять проверку?' },
      { id: 'approved', kind: 'end', label: 'Принят', position: { x: 30, y: 1 }, detail: '' },
      { id: 'rejected', kind: 'end', label: 'Отклонён', position: { x: 30, y: 2 }, detail: '' },
    ],
    edges: [
      { id: 'a', source: 'start', target: 'agent', branch: 'next' },
      { id: 'b', source: 'agent', target: 'approval', branch: 'next' },
      { id: 'c', source: 'approval', target: 'approved', branch: 'approve' },
      { id: 'd', source: 'approval', target: 'rejected', branch: 'reject' },
    ],
  };
  const workflowId = randomUUID();
  store.saveWorkflow(workflowId, 0, graph);
  const workflow = store.publishWorkflow(workflowId, 1).revisions[0];
  return { agentId, workflowId, request: {
    type: 'workflow.run.start', requestId: randomUUID(), projectId: project.id, revisionId: workflow.id, input: 'Проверить example.ts',
  } as const };
}

function run(value: DesktopValue): WorkflowRun {
  assert.ok('activations' in value);
  return value;
}

function control(run: WorkflowRun, action: 'pause' | 'resume' | 'cancel'): Extract<WorkflowRunRequest, { type: 'workflow.run.control' }> {
  return { type: 'workflow.run.control', runId: run.id, requestId: randomUUID(), expectedVersion: run.controlVersion, action };
}

function markWaiting(store: Store, request: Extract<WorkflowRunRequest, { type: 'workflow.run.start' }>): WorkflowRun {
  const id = store.workflowRuns.start(request);
  const step = store.workflowRuns.advance(id, () => false)?.event;
  assert.ok(step);
  store.append(step.turn.id, 'Результат проверки.');
  store.state(step.turn.id, 'succeeded');
  store.workflowRuns.advance(id, () => false);
  store.workflowRuns.advance(id, () => false);
  return store.workflowRuns.get(id);
}

async function waitFor(core: Core, id: string, status: WorkflowRunStatus): Promise<WorkflowRun> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const current = run(await core.handle({ type: 'workflow.run.get', runId: id }));
    if (current.status === status) return current;
    await setTimeout(10);
  }
  assert.fail(`Workflow ${id} did not reach ${status}`);
}

test('workflow reuses a pinned Pi turn and resumes the evidence-bound decision after restart', async (t) => {
  const profile = fixture(t);
  const initial = new Store(join(profile, 'state.sqlite'));
  const { agentId, request } = seed(initial, profile, { ...agent,
    piTools: [...agent.piTools, BROWSER_TOOL_CAPABILITY, BROWSER_INPUT_CAPABILITY, BROWSER_NAVIGATION_CAPABILITY] });
  initial.saveAgent(agentId, 1, { ...agent, instructions: 'Вторая версия.' });
  initial.publishAgent(agentId, 2);
  initial.close();

  let started = 0;
  let closed = 0;
  const core = new Core(profile, async ({ agent: pinned, browser }): Promise<PiSession> => {
    assert.equal(pinned?.instructions, agent.instructions);
    assert.deepEqual(pinned?.piTools, agent.piTools);
    assert.equal(browser, undefined);
    return {
      prompt: async (message, onText) => {
        started++;
        assert.match(message, /Проверь изменения\./);
        assert.ok(message.includes(request.input));
        onText('Проверено.');
        return { status: 'succeeded' };
      },
      abort: async () => {},
      close: async () => { closed++; },
    };
  }, () => {});
  let waiting: WorkflowRun;
  try {
    assert.ok(isDesktopRequest(request));
    const created = run(await core.handle(request));
    waiting = await waitFor(core, created.id, 'waiting_approval');
    assert.equal(started, 1);
    assert.equal(closed, 1);
    assert.deepEqual(waiting.activations.map(item => item.kind), ['start', 'agent', 'approval']);
    const step = waiting.activations[1];
    assert.ok(step.turnId && step.conversationId);
    assert.deepEqual(waiting.approvals[0].evidence, { kind: 'agent_text', text: 'Проверено.', turnId: step.turnId });
    const snapshot = await core.handle({ type: 'snapshot', conversationId: step.conversationId });
    assert.ok('conversations' in snapshot);
    assert.equal(snapshot.conversations.find(chat => chat.id === step.conversationId)?.managedWorkflowRunId, waiting.id);
    await assert.rejects(core.handle({ type: 'turn.send', requestId: randomUUID(), conversationId: step.conversationId, message: 'Не менять' }), /для чтения/);
    assert.equal(run(await core.handle(request)).id, waiting.id);
    await assert.rejects(core.handle({ ...request, input: 'Другой ввод' }), /requestId/);
  } finally {
    await core.close();
  }

  const reopened = new Core(profile, async () => { assert.fail('A resolved approval has no agent to replay'); }, () => {});
  try {
    const inbox = await reopened.handle({ type: 'workflow.approval.list', projectId: request.projectId });
    assert.ok('approvals' in inbox);
    assert.deepEqual(inbox.approvals, waiting.approvals);
    const active = inbox.approvals[0];
    const decision: Extract<WorkflowRunRequest, { type: 'workflow.approval.decide' }> = {
      type: 'workflow.approval.decide', approvalId: active.id, requestId: randomUUID(), expectedVersion: active.version,
      evidenceHash: active.evidenceHash, decision: 'reject',
    };
    await assert.rejects(reopened.handle({ ...decision, evidenceHash: '0'.repeat(64) }), /изменился/);
    const resolved = run(await reopened.handle(decision));
    assert.equal(resolved.status, 'succeeded');
    assert.deepEqual(resolved.activations.map(item => item.nodeId), ['start', 'agent', 'approval', 'rejected']);
    assert.equal(resolved.approvals[0].status, 'rejected');
    assert.deepEqual(await reopened.handle(decision), resolved);
    await assert.rejects(reopened.handle({ ...decision, decision: 'approve' }), /изменился/);
    assert.deepEqual(await reopened.handle({ type: 'workflow.approval.list' }), { approvals: [] });
  } finally {
    await reopened.close();
  }
});

test('v44 workflow history retains the saved prompt and cumulative usage without inventing timestamps or links', t => {
  const root = fixture(t);
  const path = join(root, 'state.sqlite');
  const store = new Store(path);
  const { request } = seed(store, root);
  const id = store.workflowRuns.start(request);
  const step = store.workflowRuns.advance(id, () => false)!.event!.turn;
  store.state(step.id, 'running');
  store.intent(step.id, {});
  store.recordActivity(step.id, { kind:'usage', input: 10, output: 2, cacheRead: 3, cacheWrite: 1 });
  store.recordActivity(step.id, { kind:'usage', input: 30, output: 7, cacheRead: 5, cacheWrite: 2, reasoning: 2 });
  store.append(step.id, 'Ответ');
  store.state(step.id, 'succeeded');
  store.workflowRuns.advance(id, () => false);
  store.close();
  const old = new DatabaseSync(path);
  old.exec('DROP TABLE workflow_turn_details; PRAGMA user_version=44;');
  old.close();
  const migrated = new Store(path);
  try {
    const activation = migrated.workflowRuns.get(id).activations[1];
    const attempt = activation.attempts![0];
    assert.deepEqual(attempt.usage, { input:30, output:7, cacheRead:5, cacheWrite:2 });
    assert.equal(attempt.startedAtMs, undefined);
    assert.equal(attempt.finishedAtMs, undefined);
    const input = migrated.workflowRuns.attemptInput({ runId: id, activationId: activation.id, turnId: step.id });
    assert.equal(input.message, step.message);
    assert.equal(input.sources, undefined);
  } finally { migrated.close(); }
});

test('workflow questions wait for the operator and continue the same attempt', async t => {
  const profile = fixture(t);
  const store = new Store(join(profile, 'state.sqlite'));
  const {request} = seed(store,profile,{...agent,piTools:[...agent.piTools,ASK_HUMAN_CAPABILITY]});
  store.close();
  const waiting=Promise.withResolvers<void>();
  const done=Promise.withResolvers<'answered'>();
  let prompts=0;
  const core = new Core(profile,async ({onHumanQuestion})=>({
    async prompt(_message,write){
      prompts++;
      assert.ok(onHumanQuestion);
      onHumanQuestion({toolCallId:'workflow-choice',question:'Какой стиль?',timeoutMs:5000,completion:done.promise,
        respond(answer){
          assert.deepEqual(answer,{kind:'answer',text:'Краткий'});
          done.resolve('answered');
          return true;
        }});
      waiting.resolve();
      await done.promise;
      write('Ответ принят');
      return {status:'succeeded'};
    },
    abort:async()=>{},close:async()=>{},
  }),()=>{});
  try {
    const initial=run(await core.handle(request));
    await waiting.promise;
    const listed=await core.handle({type:'human.questions.list'});
    assert.ok('kind' in listed && listed.kind==='human_questions');
    const [question]=listed.questions;
    assert.equal(question.status,'pending');
    const pending=run(await core.handle({type:'workflow.run.get',runId:initial.id}));
    assert.equal(pending.activations[1].turnId,question.turnId);
    await core.handle({type:'human.question.decide',questionId:question.id,conversationId:question.conversationId,
      expectedVersion:question.version,requestId:randomUUID(),decision:{kind:'answer',text:'Краткий'}});
    const result=await waitFor(core,initial.id,'waiting_approval');
    assert.equal(result.activations[1].text,'Ответ принят');
    assert.equal(prompts,1);
  } finally {done.resolve('answered');await core.close()}
});


test('workflow steer binds the active chat and deduplicates unknown delivery', async t => {
  const profile = fixture(t);
  const store = new Store(join(profile, 'state.sqlite'));
  const { request } = seed(store, profile);
  store.close();
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const messages: string[] = [];
  const core = new Core(profile, async () => ({
    prompt: async (_message, write) => {
      started.resolve();
      await finish.promise;
      write('Ответ после уточнения');
      return { status: 'succeeded' };
    },
    canSendInFlight: () => true,
    sendInFlight: async (mode, message) => { messages.push(mode + ' ' + message); return 'unknown'; },
    abort: async () => {}, close: async () => {},
  }), () => {});
  try {
    const initial = run(await core.handle(request));
    await started.promise;
    const step = run(await core.handle({ type: 'workflow.run.get', runId: initial.id })).activations[1];
    const command = { type: 'workflow.step.steer', runId: initial.id, conversationId: step.conversationId!,
      targetTurnId: step.turnId!, requestId: randomUUID(), message: 'Уточнение' } as const;
    assert.ok(isDesktopRequest(command));
    assert.ok(!isDesktopRequest({ ...command, message: ' /skill:example' }));
    assert.ok(!isDesktopRequest({ ...command, message: 'x'.repeat(4097) }));
    assert.ok(!isDesktopRequest({ ...command, fileAttachments: [] }));
    await assert.rejects(core.handle({ ...command, runId: randomUUID() }), /текущий ход/);
    await assert.rejects(core.handle({ ...command, targetTurnId: randomUUID() }), /текущий ход/);
    const queued = await core.handle(command);
    const replay = await core.handle(command);
    assert.ok('id' in replay && 'id' in queued && replay.id === queued.id);
    await assert.rejects(core.handle({ ...command, message: 'Другое' }), /requestId/);
    finish.resolve();
    const result = await waitFor(core, initial.id, 'interrupted');
    assert.equal(result.approvals.length, 0);
    assert.deepEqual(messages, ['steer Уточнение']);
    assert.equal(result.activations[1].canRetry, undefined);
  } finally { finish.resolve(); await core.close(); }
});

test('resume persists a single targeted note through restart, handing off only the final answer', t => {
  const profile = fixture(t);
  const path = join(profile, 'state.sqlite');
  let store = new Store(path);
  try {
    const { request } = seed(store, profile);
    const graph = store.workflowRevision(request.revisionId).graph;
    const id = randomUUID();
    graph.nodes.push({ ...graph.nodes[1], id: 'editor', previousAgentOutput: true });
    graph.edges[1].target = 'editor';
    graph.edges.push({ id: 'more', source: 'editor', target: 'approval', branch: 'next' });
    store.saveWorkflow(id, 0, graph);
    const revisionId = store.publishWorkflow(id, 1).revisions[0].id;
    const runId = store.workflowRuns.start({ ...request, revisionId });
    const first = store.workflowRuns.advance(runId, () => false)!.event!.turn;
    store.workflowRuns.control(control(store.workflowRuns.get(runId), 'pause'));
    store.append(first.id, '🌐 Старый ответ');
    store.beginWorkflowAnswer(first.id);
    store.append(first.id, 'Итог');
    store.state(first.id, 'succeeded');
    store.workflowRuns.advance(runId, () => false);
    const paused = store.workflowRuns.get(runId);
    assert.equal(paused.nextNodeId, 'editor');
    assert.equal(paused.activations[1].text, 'Итог');
    assert.equal(store.turn(first.id).text, '🌐 Старый ответИтог');
    const resume = { ...control(paused, 'resume'), instruction: { nodeId: 'editor', text: 'NOTE_134' } };
    assert.ok(isDesktopRequest(resume));
    assert.ok(!isDesktopRequest({ ...resume, action: 'cancel' }));
    assert.ok(!isDesktopRequest({ ...resume, instruction: { nodeId: 'editor', text: ' ' } }));
    assert.throws(() => store.workflowRuns.control({ ...resume, instruction: { nodeId: 'agent', text: 'wrong' } }), /Следующий шаг/);
    store.workflowRuns.control(resume);
    store.close();
    store = new Store(path);
    store.workflowRuns.control(resume);
    assert.throws(() => store.workflowRuns.control({ ...resume, instruction: undefined }), /requestId/);
    const next = store.workflowRuns.advance(runId, () => false)!.event!.turn;
    assert.equal(next.message.split('NOTE_134').length, 2);
    assert.match(next.message, /Итог/);
    assert.doesNotMatch(next.message, /Старый ответ/);
  } finally { store.close(); }
});

test('dispatched Work agents cannot repeat a possible project action via retry', async t => {
  const profile = fixture(t);
  const store = new Store(join(profile, 'state.sqlite'));
  const { request } = seed(store, profile, { ...agent, piTools: ['read','write','edit'] });
  store.close();
  const core = new Core(profile, async ({ agent: pinned }) => ({
    prompt: async (_message, _text, record) => {
      assert.deepEqual(pinned?.piTools, ['read','write','edit']);
      record?.({ kind: 'tool', id: '1', name: 'write', status: 'succeeded' });
      return { status: 'failed', error: 'Ошибка после записи' };
    },
    abort: async () => {}, close: async () => {},
  }), () => {});
  try {
    const initial = run(await core.handle(request));
    const failed = await waitFor(core, initial.id, 'failed');
    const step = failed.activations[1];
    assert.deepEqual(step.projectActions, [{ name: 'write', status: 'succeeded' }]);
    const files = { type: 'workflow.attempt.files', runId: initial.id, activationId: step.id, turnId: step.turnId! } as const;
    assert.ok(isDesktopRequest(files));
    assert.ok(!isDesktopRequest({ ...files, root: 'other' }));
    await assert.rejects(core.handle({ ...files, activationId: randomUUID() }), /Снимок/);
    await assert.rejects(core.handle({ ...files, turnId: randomUUID() }), /Снимок/);
    assert.equal(step.attempts![0].fileReview, 'available');
    const compared = await core.handle(files);
    assert.ok('kind' in compared && compared.kind === 'workflow_file_comparison');
    assert.doesNotMatch(JSON.stringify(compared), /sha256|baseline/);
    assert.equal(step.canRetry, undefined);
    await assert.rejects(core.handle({ type: 'workflow.activation.retry', runId: initial.id, activationId: step.id,
      requestId: randomUUID(), expectedAttempt: 1 }), /повтор недоступен/);
  } finally { await core.close(); }
});

test('workflow agent dispatch stays sequential through process retirement and releases the slot at approval', async (t) => {
  const profile = fixture(t);
  const store = new Store(join(profile, 'state.sqlite'));
  const { request } = seed(store, profile);
  store.close();
  const closing = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  let opened = 0;
  const core = new Core(profile, async () => {
    const first = ++opened === 1;
    return {
      prompt: async (_message, onText) => { onText('Текст.'); return { status: 'succeeded' }; },
      abort: async () => {},
      close: async () => {
        if (first) {
          closing.resolve();
          await closed.promise;
        }
      },
    };
  }, () => {});
  try {
    const first = run(await core.handle(request));
    await closing.promise;
    const next = run(await core.handle({ ...request, requestId: randomUUID() }));
    assert.equal(next.status, 'queued');
    assert.equal(opened, 1);
    closed.resolve();
    await waitFor(core, first.id, 'waiting_approval');
    await waitFor(core, next.id, 'waiting_approval');
    assert.equal(opened, 2);
  } finally {
    closed.resolve();
    await core.close();
  }
});

test('oversized Pi output stays in the step chat and cannot become approval evidence', async (t) => {
  const profile = fixture(t);
  const store = new Store(join(profile, 'state.sqlite'));
  const { request } = seed(store, profile);
  store.close();
  const text = 'x'.repeat(16_001);
  const core = new Core(profile, async () => ({
    prompt: async (_message, onText) => { onText(text); return { status: 'succeeded' }; },
    abort: async () => {}, close: async () => {},
  }), () => {});
  try {
    const initial = run(await core.handle(request));
    const failed = await waitFor(core, initial.id, 'failed');
    const step = failed.activations[1];
    assert.equal(step.text?.length, 16_000);
    assert.equal(failed.approvals.length, 0);
    assert.ok(step.conversationId);
    const chat = await core.handle({ type: 'snapshot', conversationId: step.conversationId });
    assert.ok('turns' in chat);
    assert.equal(chat.turns[0].text, text);
  } finally {
    await core.close();
  }
});

test('restart resumes an undispatched workflow turn and never replays a dispatched unknown attempt', async (t) => {
  for (const dispatched of [true, false]) {
    const profile = fixture(t);
    const store = new Store(join(profile, 'state.sqlite'));
    const { request } = seed(store, profile, { ...agent, piTools: ['read', 'write'] });
    const id = store.workflowRuns.start(request);
    const step = store.workflowRuns.advance(id, () => false)?.event;
    assert.ok(step);
    store.state(step.turn.id, 'running');
    if (dispatched) {
      store.intent(step.turn.id, {});
      store.recordActivity(step.turn.id, { kind: 'tool', name: 'write', id: '1', status: 'running' });
    }
    store.close();

    let prompts = 0;
    const recovered = new Core(profile, async () => ({
      prompt: async (_message, onText) => { prompts++; onText('Продолжено.'); return { status: 'succeeded' }; },
      abort: async () => {}, close: async () => {},
    }), () => {});
    try {
      const current = await waitFor(recovered, id, dispatched ? 'interrupted' : 'waiting_approval');
      assert.equal(prompts, dispatched ? 0 : 1);
      assert.equal(current.activations[1].turnId, step.turn.id);
      assert.equal(current.activations[1].status, dispatched ? 'interrupted' : 'succeeded');
      if (dispatched) {
        assert.deepEqual(current.activations[1].projectActions, [{ name: 'write', status: 'unknown' }]);
        assert.ok(current.activations[1].attempts![0].startedAtMs);
        assert.equal(current.activations[1].attempts![0].finishedAtMs, undefined);
      }
    } finally {
      await recovered.close();
    }
  }
});

test('pause settles the active step, persists without scheduling the next node, and resumes exactly once', async (t) => {
  const profile = fixture(t);
  const store = new Store(join(profile, 'state.sqlite'));
  const { request } = seed(store, profile);
  store.close();
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const core = new Core(profile, async () => ({
    prompt: async (_message, onText) => {
      started.resolve();
      await finish.promise;
      onText('Текст.');
      return { status: 'succeeded' };
    },
    abort: async () => { assert.fail('Pause aborted an active step'); }, close: async () => {},
  }), () => {});
  let paused: WorkflowRun;
  try {
    const initial = run(await core.handle(request));
    await started.promise;
    const pause = control(initial, 'pause');
    assert.ok(isDesktopRequest(pause));
    const pausing = run(await core.handle(pause));
    assert.equal(pausing.status, 'pausing');
    assert.equal(pausing.desiredState, 'paused');
    assert.equal(pausing.controlVersion, 2);
    assert.deepEqual(run(await core.handle(pause)), pausing);
    await assert.rejects(core.handle({ ...pause, action: 'cancel' }), /requestId/);
    await assert.rejects(core.handle(control(initial, 'resume')), /изменилось/);
    finish.resolve();
    paused = await waitFor(core, initial.id, 'paused');
    assert.deepEqual(paused.activations.map(item => item.kind), ['start', 'agent']);
    assert.equal(paused.approvals.length, 0);
  } finally {
    finish.resolve();
    await core.close();
  }

  const restarted = new Core(profile, async () => { assert.fail('Resume re-ran the prior agent'); }, () => {});
  try {
    assert.deepEqual(run(await restarted.handle({ type: 'workflow.run.get', runId: paused.id })), paused);
    const resume = control(paused, 'resume');
    const waiting = run(await restarted.handle(resume));
    assert.equal(waiting.status, 'waiting_approval');
    assert.equal(waiting.desiredState, 'running');
    assert.equal(waiting.controlVersion, 3);
    assert.equal(waiting.approvals.length, 1);
    assert.deepEqual(run(await restarted.handle(resume)), waiting);
  } finally {
    await restarted.close();
  }
});

test('a paused gate accepts a decision without scheduling and cancellation expires pending approval evidence', async (t) => {
  const profile = fixture(t);
  const store = new Store(join(profile, 'state.sqlite'));
  const { request } = seed(store, profile);
  const first = markWaiting(store, request);
  const second = markWaiting(store, { ...request, requestId: randomUUID() });
  store.close();
  const core = new Core(profile, async () => { assert.fail('A gate started a new agent'); }, () => {});
  try {
    const paused = run(await core.handle(control(first, 'pause')));
    assert.equal(paused.status, 'paused');
    assert.equal(paused.approvals[0].status, 'pending');
    const firstApproval = paused.approvals[0];
    const decision = { type: 'workflow.approval.decide', approvalId: firstApproval.id, evidenceHash: firstApproval.evidenceHash,
      requestId: randomUUID(), expectedVersion: firstApproval.version, decision: 'approve' } as const;
    const decided = run(await core.handle(decision));
    assert.equal(decided.status, 'paused');
    assert.equal(decided.approvals[0].status, 'approved');
    assert.ok(decided.activations.every(item => item.kind !== 'end'));
    assert.equal(run(await core.handle(control(decided, 'resume'))).status, 'succeeded');

    const cancel = control(second, 'cancel');
    const cancelled = run(await core.handle(cancel));
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.desiredState, 'cancelled');
    assert.equal(cancelled.approvals[0].status, 'expired');
    assert.equal(cancelled.approvals[0].version, second.approvals[0].version + 1);
    assert.equal(cancelled.activations.at(-1)?.status, 'cancelled');
    assert.deepEqual(run(await core.handle(cancel)), cancelled);
    await assert.rejects(core.handle({ ...decision, approvalId: second.approvals[0].id, evidenceHash: second.approvals[0].evidenceHash }), /изменился/);
    assert.deepEqual(await core.handle({ type: 'workflow.approval.list' }), { approvals: [] });
  } finally {
    await core.close();
  }
});

test('an active cancellation waits for Pi and preserves unknown or completed step outcomes', async (t) => {
  for (const unknown of [false, true]) {
    const profile = fixture(t);
    const store = new Store(join(profile, 'state.sqlite'));
    const { request } = seed(store, profile);
    store.close();
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let aborts = 0;
    const core = new Core(profile, async () => ({
      prompt: async (_message, onText) => {
        started.resolve();
        await finish.promise;
        if (unknown) throw new Error('RPC disconnected before confirming abort');
        onText('Ответ уже был завершён.');
        return { status: 'succeeded' };
      },
      abort: async () => { aborts++; }, close: async () => {},
    }), () => {});
    try {
      const initial = run(await core.handle(request));
      await started.promise;
      const cancel = control(initial, 'cancel');
      const cancelling = run(await core.handle(cancel));
      assert.equal(cancelling.status, 'cancelling');
      assert.equal(cancelling.desiredState, 'cancelled');
      assert.equal(aborts, 1);
      assert.deepEqual(run(await core.handle(cancel)), cancelling);
      assert.equal(aborts, 1);
      finish.resolve();
      const result = await waitFor(core, initial.id, unknown ? 'interrupted' : 'cancelled');
      assert.equal(result.activations.at(-1)?.status, unknown ? 'interrupted' : 'succeeded');
      assert.equal(result.approvals.length, 0);
      await assert.rejects(core.handle(control(result, 'resume')), /изменилось/);
    } finally {
      finish.resolve();
      await core.close();
    }
  }
});

test('restart honors committed pause or cancellation before a managed turn may dispatch', async (t) => {
  for (const action of ['pause', 'cancel'] as const) {
    const profile = fixture(t);
    const store = new Store(join(profile, 'state.sqlite'));
    const { request } = seed(store, profile);
    const id = store.workflowRuns.start(request);
    const step = store.workflowRuns.advance(id, () => false)?.event;
    assert.ok(step);
    store.state(step.turn.id, 'running');
    store.workflowRuns.control(control(store.workflowRuns.get(id), action));
    store.close();
    let opened = 0;
    const restarted = new Core(profile, async () => {
      opened++;
      return {
        prompt: async (_message, onText) => { onText('Текст.'); return { status: 'succeeded' }; },
        abort: async () => {}, close: async () => {},
      };
    }, () => {});
    try {
      const stopped = await waitFor(restarted, id, action === 'pause' ? 'paused' : 'cancelled');
      assert.equal(opened, 0);
      assert.equal(stopped.activations.at(-1)?.status, action === 'pause' ? 'paused' : 'cancelled');
      const other = run(await restarted.handle({ ...request, requestId: randomUUID() }));
      await waitFor(restarted, other.id, 'waiting_approval');
      assert.equal(opened, 1);
      if (action === 'pause') {
        await restarted.handle(control(stopped, 'resume'));
        const resumed = await waitFor(restarted, id, 'waiting_approval');
        assert.equal(resumed.activations[1].turnId, step.turn.id);
        assert.equal(opened, 2);
      }
    } finally {
      await restarted.close();
    }
  }
});

for (const version of [8, 9]) {
  test(`upgrading a v${version} database preserves approval evidence and initializes control versions`, (t) => {
    const profile = fixture(t);
    const filename = join(profile, 'state.sqlite');
    const store = new Store(filename);
    const { request } = seed(store, profile);
    const waiting = markWaiting(store, request);
    store.close();
    const legacy = new DatabaseSync(filename);
    legacy.exec(`${dropChatGroupSchema}DROP TABLE artifacts; DROP TABLE artifact_blobs;
      DROP TABLE mcp_invocations; DROP TABLE mcp_grants;
      DROP TABLE workflow_check_executions; DROP TABLE workflow_check_authorizations;
      DROP INDEX workflow_check_run_approval; ALTER TABLE workflow_runs DROP COLUMN check_approval_id;
      DROP TABLE human_questions; ALTER TABLE workflow_activations DROP COLUMN superseded_by_rework_id; DROP TABLE workflow_reworks;
      DROP TABLE workflow_comments; DROP TABLE IF EXISTS project_file_reverts;
      DROP TABLE conversation_forks; DROP TABLE workflow_run_controls; DROP INDEX workflow_single_agent;
      ALTER TABLE workflow_activations DROP COLUMN branch;
      ALTER TABLE workflow_activations DROP COLUMN parked;
      CREATE UNIQUE INDEX workflow_single_agent ON workflow_activations ((1)) WHERE status = 'running';
      ALTER TABLE workflow_approvals DROP COLUMN expired_at;
      ALTER TABLE workflow_runs DROP COLUMN desired_state;
      ALTER TABLE workflow_runs DROP COLUMN control_version;
      ${version === 8 ? 'ALTER TABLE turns DROP COLUMN file_attachments;' : ''}
      PRAGMA user_version = ${version};`);
    legacy.close();
    const migrated = new Store(filename);
    try {
      assert.deepEqual(migrated.workflowRuns.get(waiting.id), waiting);
      const pause = control(waiting, 'pause');
      migrated.workflowRuns.control(pause);
      const paused = migrated.workflowRuns.get(waiting.id);
      assert.equal(paused.status, 'paused');
      assert.equal(paused.controlVersion, 2);
      assert.deepEqual(paused.approvals, waiting.approvals);
    } finally {
      migrated.close();
    }
  });
}

test('upgrading a v7 database keeps published workflow IDs and can start the stored revision', (t) => {
  const profile = fixture(t);
  const filename = join(profile, 'state.sqlite');
  const store = new Store(filename);
  const { request } = seed(store, profile);
  const original = store.workflowRevision(request.revisionId);
  store.close();
  const v7 = new DatabaseSync(filename);
  v7.exec(`${dropChatGroupSchema}DROP TABLE artifacts; DROP TABLE artifact_blobs;
    DROP TABLE mcp_invocations; DROP TABLE mcp_grants;
    DROP TABLE workflow_check_executions; DROP TABLE workflow_check_authorizations;
    DROP INDEX workflow_check_run_approval; ALTER TABLE workflow_runs DROP COLUMN check_approval_id;
    DROP TABLE human_questions; ALTER TABLE workflow_activations DROP COLUMN superseded_by_rework_id; DROP TABLE workflow_reworks;
    DROP TABLE workflow_comments; DROP TABLE IF EXISTS project_file_reverts;
    DROP TABLE conversation_forks; DROP TABLE workflow_run_controls; DROP TABLE workflow_approvals; DROP TABLE workflow_attempts; DROP TABLE workflow_activations;
    ALTER TABLE conversations DROP COLUMN managed_workflow_run_id; ALTER TABLE turns DROP COLUMN file_attachments;
    DROP TABLE workflow_runs; PRAGMA user_version = 7;`);
  v7.close();

  const migrated = new Store(filename);
  try {
    assert.deepEqual(migrated.workflowRevision(request.revisionId), original);
    const id = migrated.workflowRuns.start(request);
    assert.equal(migrated.workflowRuns.get(id).status, 'queued');
  } finally {
    migrated.close();
  }
});
