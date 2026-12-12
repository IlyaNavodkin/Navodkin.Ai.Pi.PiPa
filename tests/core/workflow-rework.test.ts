import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { isDesktopRequest, type AgentSettings, type DesktopValue } from '../../packages/contracts';
import type { WorkflowGraph } from '../../packages/contracts/workflow';
import {
  MAX_WORKFLOW_REWORK_FEEDBACK_LENGTH, type WorkflowApproval, type WorkflowRun, type WorkflowRunRequest, type WorkflowRunStatus,
} from '../../packages/contracts/workflow-run';
import { Core } from '../../packages/core/core';
import { Store } from '../../packages/core/store';

const instructions = 'Закреплённая первая ревизия.';
const input = 'Рассмотреть локальный пример.';
const initialReport = 'ИСХОДНЫЙ отчёт.';
const revisedReport = 'Исправленный отчёт.';
const helperReport = 'Подтверждение первоначальной ветки.';
const feedback = '  Уточни "пример".\nПроверь связь.  ';
const settings: AgentSettings = {
  name: 'Проверяющий', description: '', avatar: 'grid', avatarTone: 'iris', model: 'default', thinking: 'default',
  instructions, piTools: ['read'], mcpTools: [],
};

function fixture(t: TestContext): string {
  const tmp = realpathSync(tmpdir());
  const directory = mkdtempSync(join(tmp, 'pi-pa-rework-'));
  t.after(() => {
    const resolved = realpathSync(directory);
    assert.equal(dirname(resolved), tmp);
    rmSync(resolved, { recursive: true, force: true, maxRetries: 3 });
  });
  return directory;
}

function seed(store: Store, projectRoot: string, cyclic = false) {
  const projectId = store.project(projectRoot, 'Репозиторий').id;
  const agentId = randomUUID();
  store.saveAgent(agentId, 0, settings);
  const agentRevisionId = store.publishAgent(agentId, 1).revisions[0].id;
  const graph: WorkflowGraph = {
    name: 'Сценарий доработки',
    nodes: [
      { id: 'start', kind: 'start', label: 'Начало', position: { x: 0, y: 1 }, detail: '' },
      { id: 'report', kind: 'agent', label: 'Отчёт', position: { x: 1, y: 1 }, detail: 'Подготовь отчёт.', agentRevisionId },
      { id: 'condition', kind: 'condition', label: 'Выбрать ветку', position: { x: 2, y: 1 }, detail: '',
        predicate: { source: { type: 'agent_output', nodeId: 'report' }, operator: 'contains', value: 'ИСХОДНЫЙ' },
        ...(cyclic ? { maxVisits: 2 } : {}) },
      { id: 'helper', kind: 'agent', label: 'Уточнение', position: { x: 3, y: 0 }, detail: 'Подтверди исходную ветку.', agentRevisionId },
      { id: 'approval', kind: 'approval', label: 'Решение', position: { x: 4, y: 1 }, detail: 'Принять отчёт?' },
      { id: 'accepted', kind: 'end', label: 'Принят', position: { x: 5, y: 0 }, detail: '' },
      { id: 'rejected', kind: 'end', label: 'Отклонён', position: { x: 5, y: 2 }, detail: '' },
    ],
    edges: [
      { id: 'a', source: 'start', target: 'report', branch: 'next' },
      { id: 'b', source: 'report', target: 'condition', branch: 'next' },
      { id: 'c', source: 'condition', target: 'helper', branch: 'yes' },
      { id: 'd', source: 'condition', target: 'approval', branch: 'no' },
      { id: 'e', source: 'helper', target: cyclic ? 'report' : 'approval', branch: 'next' },
      { id: 'f', source: 'approval', target: 'accepted', branch: 'approve' },
      { id: 'g', source: 'approval', target: 'rejected', branch: 'reject' },
    ],
  };
  const workflowId = randomUUID();
  store.saveWorkflow(workflowId, 0, graph);
  const revisionId = store.publishWorkflow(workflowId, 1).revisions[0].id;
  store.saveAgent(agentId, 1, { ...settings, instructions: 'Новая незакреплённая ревизия.' });
  store.publishAgent(agentId, 2);
  return { type: 'workflow.run.start', requestId: randomUUID(), projectId, revisionId, input } as const;
}

function workflow(response: DesktopValue): WorkflowRun {
  assert.ok('activations' in response);
  return response;
}

async function waitFor(core: Core, id: string, status: WorkflowRunStatus): Promise<WorkflowRun> {
  for (let attempt = 0; attempt < 160; attempt++) {
    const current = workflow(await core.handle({ type: 'workflow.run.get', runId: id }));
    if (current.status === status) return current;
    await wait(10);
  }
  assert.fail('Workflow did not reach ' + status);
}

function decision(item: WorkflowApproval): Extract<WorkflowRunRequest, { type: 'workflow.approval.decide' }> {
  return { type: 'workflow.approval.decide', approvalId: item.id, expectedVersion: item.version, evidenceHash: item.evidenceHash,
    decision: 'approve', requestId: randomUUID() };
}

function rework(run: WorkflowRun): Extract<WorkflowRunRequest, { type: 'workflow.activation.rework' }> {
  const source = run.activations.find(item => item.nodeId === 'report');
  assert.ok(source?.turnId);
  return { type: 'workflow.activation.rework', runId: run.id, activationId: source.id, expectedTurnId: source.turnId,
    expectedVersion: run.controlVersion, requestId: randomUUID(), feedback };
}

test('rework invalidates the effective suffix and creates a new approval for the revised output', async t => {
  const profile = fixture(t);
  const storage = new Store(join(profile, 'state.sqlite'));
  const start = seed(storage, profile);
  storage.close();
  const prompts: string[] = [];
  const core = new Core(profile, async ({ agent }) => ({
    prompt: async (message, onText) => {
      assert.equal(agent?.instructions, instructions);
      assert.ok(message.includes(input));
      prompts.push(message);
      onText(message.includes('feedback') ? revisedReport : message.startsWith('Подтверди') ? helperReport : initialReport);
      return { status: 'succeeded' };
    },
    abort: async () => {}, close: async () => {},
  }), () => {});
  try {
    const started = workflow(await core.handle(start));
    const firstGate = await waitFor(core, started.id, 'waiting_approval');
    const request = decision(firstGate.approvals[0]);
    assert.equal(firstGate.activations.some(step => step.canRework), false);
    await assert.rejects(core.handle(rework(firstGate)), /завершившемся запуске/);
    await core.handle(request);
    const initial = await waitFor(core, started.id, 'succeeded');
    const old = initial.activations.find(item => item.nodeId === 'report');
    assert.ok(old?.canRework && old.turnId && old.conversationId);
    assert.equal(initial.activations.find(item => item.kind === 'condition')?.branch, 'yes');
    assert.equal(initial.approvals[0].status, 'approved');
    assert.deepEqual(initial.approvals[0].evidence, {
      kind: 'agent_text', text: helperReport, turnId: initial.activations.find(item => item.nodeId === 'helper')?.turnId,
    });

    const command = rework(initial);
    assert.ok(isDesktopRequest(command));
    assert.equal(isDesktopRequest({ ...command, feedback: ' ' }), false);
    assert.equal(isDesktopRequest({ ...command, feedback: 'x'.repeat(MAX_WORKFLOW_REWORK_FEEDBACK_LENGTH + 1) }), false);
    await assert.rejects(core.handle({ ...command, expectedVersion: command.expectedVersion + 1 }), /Версия запуска/);
    await assert.rejects(core.handle({ ...command, expectedTurnId: randomUUID() }), /Результат шага/);
    await Promise.all([core.handle(command), core.handle(command)]);
    const secondGate = await waitFor(core, started.id, 'waiting_approval');
    assert.equal(secondGate.rework?.feedback, feedback);
    assert.equal(secondGate.rework?.previousStatus, 'succeeded');
    assert.equal(secondGate.rework?.sourceActivationId, old.id);
    assert.equal(secondGate.controlVersion, initial.controlVersion + 1);
    assert.deepEqual(secondGate.activations[0], initial.activations[0]);
    assert.deepEqual(secondGate.activations.filter(item => item.supersededByReworkId).map(item => item.id),
      initial.activations.slice(1).map(item => item.id));
    const active = secondGate.activations.filter(item => !item.supersededByReworkId);
    assert.deepEqual(active.map(item => item.nodeId), ['start', 'report', 'condition', 'approval']);
    assert.equal(active[1].id, secondGate.rework?.replacementActivationId);
    assert.equal(active[1].visitNumber, 2);
    assert.notEqual(active[1].turnId, old.turnId);
    assert.notEqual(active[1].conversationId, old.conversationId);
    assert.equal(active[2].branch, 'no');
    assert.equal(secondGate.approvals[0].status, 'approved');
    assert.equal(secondGate.approvals[0].supersededByReworkId, secondGate.rework?.id);
    assert.deepEqual(secondGate.approvals[0].evidence, initial.approvals[0].evidence);
    const newApproval = secondGate.approvals[1];
    assert.notEqual(newApproval.evidenceHash, initial.approvals[0].evidenceHash);
    assert.deepEqual(newApproval.evidence, { kind: 'agent_text', text: revisedReport, turnId: active[1].turnId });
    assert.deepEqual(await core.handle({ type: 'workflow.approval.list', projectId: start.projectId }), { approvals: [newApproval] });
    await assert.rejects(core.handle({ ...request, requestId: randomUUID() }), /Запрос подтверждения изменился/);
    assert.deepEqual(await core.handle(request), secondGate);
    await assert.rejects(core.handle({ ...command, feedback: 'other' }), /Конфликт requestId/);
    await assert.rejects(core.handle({ ...command, requestId: randomUUID() }), /уже была доработка/);
    await core.handle(decision(newApproval));
    const final = await waitFor(core, started.id, 'succeeded');
    assert.equal(final.activations.filter(item => !item.supersededByReworkId).at(-1)?.nodeId, 'accepted');
    assert.deepEqual(await core.handle(command), final);
    assert.deepEqual(prompts.length, 3);
    assert.ok(prompts[2].includes(JSON.stringify({ feedback, previousOutput: initialReport })));
    const history = await core.handle({ type: 'snapshot', conversationId: old.conversationId });
    assert.ok('turns' in history && history.turns[0].text === initialReport);
  } finally { await core.close(); }
});

test('a confirmed retry preserves the exact rework prompt and the original failed run outcome', async t => {
  const profile = fixture(t);
  const storage = new Store(join(profile, 'state.sqlite'));
  const start = seed(storage, profile);
  storage.close();
  const replacements: string[] = [];
  const core = new Core(profile, async ({ agent }) => ({
    prompt: async (message, onText) => {
      assert.equal(agent?.instructions, instructions);
      if (message.includes('feedback')) {
        replacements.push(message);
        if (replacements.length === 1) return { status: 'failed', error: 'Ошибка доработки подтверждена.' };
        onText(revisedReport);
      } else {
        if (message.startsWith('Подтверди')) return { status: 'failed', error: 'Исходная ошибка шага подтверждена.' };
        onText(initialReport);
      }
      return { status: 'succeeded' };
    },
    abort: async () => {}, close: async () => {},
  }), () => {});
  try {
    const started = workflow(await core.handle(start));
    const first = await waitFor(core, started.id, 'failed');
    assert.equal(first.activations.find(item => item.nodeId === 'report')?.canRework, true);
    await core.handle(rework(first));
    const failed = await waitFor(core, started.id, 'failed');
    assert.equal(failed.rework?.previousStatus, 'failed');
    const replacement = failed.activations.find(item => item.id === failed.rework?.replacementActivationId);
    assert.ok(replacement?.canRetry);
    await core.handle({
      type: 'workflow.activation.retry', runId: failed.id, activationId: replacement.id, requestId: randomUUID(), expectedAttempt: 1,
    });
    const accepted = await waitFor(core, started.id, 'waiting_approval');
    const successful = accepted.activations.find(item => item.id === replacement.id);
    assert.deepEqual(successful?.attempts?.map(item => item.status), ['failed', 'succeeded']);
    assert.deepEqual(replacements, [replacements[0], replacements[0]]);
    assert.ok(replacements[0].includes(JSON.stringify({ feedback, previousOutput: initialReport })));
  } finally { await core.close(); }
});

test('recovery resumes unclaimed rework once and preserves a dispatched unknown outcome', async t => {
  for (const dispatched of [false, true]) {
    const profile = fixture(t);
    const store = new Store(join(profile, 'state.sqlite'));
    const start = seed(store, profile);
    const id = store.workflowRuns.start(start);
    const original = store.workflowRuns.advance(id, () => false)?.event;
    assert.ok(original);
    store.append(original.turn.id, revisedReport);
    store.state(original.turn.id, 'succeeded');
    store.workflowRuns.advance(id, () => false);
    store.workflowRuns.advance(id, () => false);
    store.workflowRuns.decide(decision(store.workflowRuns.get(id).approvals[0]));
    store.workflowRuns.advance(id, () => false);
    const command = rework(store.workflowRuns.get(id));
    const event = store.workflowRuns.rework(command);
    assert.ok(event);
    if (dispatched) {
      store.workflowRuns.advance(id, () => false);
      store.state(event.turn.id, 'running');
      store.intent(event.turn.id);
    }
    store.close();

    let prompts = 0;
    const core = new Core(profile, async () => ({
      prompt: async (message, onText) => {
        prompts++;
        assert.ok(message.includes(JSON.stringify({ feedback, previousOutput: revisedReport })));
        onText(revisedReport);
        return { status: 'succeeded' };
      },
      abort: async () => {}, close: async () => {},
    }), () => {});
    try {
      const restored = await waitFor(core, id, dispatched ? 'interrupted' : 'waiting_approval');
      const current = restored.activations.find(item => item.id === restored.rework?.replacementActivationId);
      assert.equal(current?.turnId, event.turn.id);
      assert.equal(prompts, dispatched ? 0 : 1);
      assert.deepEqual(await core.handle(command), restored);
      assert.equal(restored.activations.some(item => item.canRework), false);
      assert.equal(restored.activations.some(item => item.canRetry), false);
    } finally { await core.close(); }
  }
});

test('acyclic-only rework does not admit a bounded loop that has not been traversed', async t => {
  const profile = fixture(t);
  const storage = new Store(join(profile, 'state.sqlite'));
  const start = seed(storage, profile, true);
  storage.close();
  const core = new Core(profile, async () => ({
    prompt: async (_message, onText) => { onText(revisedReport); return { status: 'succeeded' }; },
    abort: async () => {}, close: async () => {},
  }), () => {});
  try {
    const started = workflow(await core.handle(start));
    const waiting = await waitFor(core, started.id, 'waiting_approval');
    await core.handle(decision(waiting.approvals[0]));
    const done = await waitFor(core, started.id, 'succeeded');
    assert.equal(done.activations.some(item => item.canRework), false);
    await assert.rejects(core.handle(rework(done)), /без неизвестных исходов и циклов/);
  } finally { await core.close(); }
});
