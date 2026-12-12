import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import type { DesktopValue } from '../../packages/contracts';
import type { ResultFormat, WorkflowGraph } from '../../packages/contracts/workflow';
import type { WorkflowReviewResult, WorkflowRun, WorkflowRunStatus } from '../../packages/contracts/workflow-run';
import { Core } from '../../packages/core/core';
import { Store } from '../../packages/core/store';
import { validateWorkflowAgentResult, workflowResultInstructions } from '../../packages/core/workflow-result';

const verdict: WorkflowReviewResult = {
  verdict: 'BLOCK', summary: 'Нет доступной проверки.',
  findings: [{ severity: 'high', description: 'Не хватает файла.', file: 'sample.txt', line: 7 },
    { severity: 'low', description: 'Дополнительная запись' }], artifacts: ['check-report.txt'],
};

test('structured workflow JSON requires a complete bounded JSON value', () => {
  for (const [source, value] of [['  null\n', null], ['true', true], ['42', 42], ['"message"', 'message'], ['[1,{"a":2}]', [1, { a: 2 }]]] as const) {
    assert.deepEqual(validateWorkflowAgentResult('json', source), { ok: true, result: { format: 'json', value } });
  }
  for (const source of [
    '', 'result {"a":1}', '```json\n{}\n```', '{} []', '{"unfinished":', '1e400', '9007199254740993',
    JSON.stringify('x'.repeat(16_000)), '['.repeat(34) + '0' + ']'.repeat(34), JSON.stringify(Array(4096).fill(0)),
  ]) assert.equal(validateWorkflowAgentResult('json', source).ok, false);
  assert.equal(workflowResultInstructions('text'), '');
  assert.equal(workflowResultInstructions(undefined), '');
});

test('workflow verdict validation enforces the review-result schema', () => {
  for (const status of ['PASS', 'FAIL', 'BLOCK'] as const) {
    const value = { ...verdict, verdict: status };
    assert.deepEqual(validateWorkflowAgentResult('verdict', JSON.stringify(value)), { ok: true, result: { format: 'verdict', value } });
  }
  const { findings: _omitted, ...missing } = verdict;
  for (const value of [
    null, [], missing, { ...verdict, note: 'extra' }, { ...verdict, verdict: 'pass' }, { ...verdict, summary: '' },
    { ...verdict, artifacts: [''] }, { ...verdict, artifacts: [9] },
    { ...verdict, findings: [{ severity: 'medium', description: '', line: 1 }] },
    { ...verdict, findings: [{ severity: 'minor', description: 'Note' }] },
    { ...verdict, findings: [{ severity: 'high', description: 'Note', file: '', line: 1 }] },
    { ...verdict, findings: [{ severity: 'high', description: 'Note', file: 'a', line: 0 }] },
    { ...verdict, findings: [{ severity: 'high', description: 'Note', file: 'a', line: 1.5 }] },
    { ...verdict, findings: [{ severity: 'high', description: 'Note', priority: 1 }] },
  ]) assert.equal(validateWorkflowAgentResult('verdict', JSON.stringify(value)).ok, false);
});

function fixture(t: TestContext): string {
  const tmp = realpathSync(tmpdir());
  const root = mkdtempSync(join(tmp, 'pi-pa-workflow-result-'));
  t.after(() => {
    const resolved = realpathSync(root);
    assert.equal(dirname(resolved), tmp);
    assert.ok(basename(resolved).startsWith('pi-pa-workflow-result-'));
    rmSync(resolved, { recursive: true, force: true, maxRetries: 3 });
  });
  return root;
}

function publish(store: Store, profile: string, format: ResultFormat, requirePass = false) {
  const projectId = store.project(profile, 'Тест').id;
  const agentId = randomUUID();
  store.saveAgent(agentId, 0, { name: 'Проверяющий', description: '', avatar: 'grid', avatarTone: 'iris',
    model: 'default', thinking: 'default', instructions: 'Закреплённая инструкция.', piTools: ['read'], mcpTools: [] });
  const agentRevisionId = store.publishAgent(agentId, 1).revisions[0].id;
  const graph: WorkflowGraph = { name: `Формат ${format}`, nodes: [
    { id: 'start', kind: 'start', label: 'Старт', position: { x: 0, y: 0 }, detail: '' },
    { id: 'agent', kind: 'agent', label: 'Агент', position: { x: 1, y: 0 }, detail: 'Проверь изменения.', agentRevisionId, resultFormat: format,
      ...(requirePass ? { reviewPolicy: 'require_pass' as const } : {}) },
    { id: 'approval', kind: 'approval', label: 'Решение', position: { x: 2, y: 0 }, detail: 'Принять проверку?' },
    { id: 'end', kind: 'end', label: 'Финиш', position: { x: 3, y: 0 }, detail: '' },
  ], edges: [
    { id: 'a', source: 'start', target: 'agent', branch: 'next' },
    { id: 'b', source: 'agent', target: 'approval', branch: 'next' },
    { id: 'c', source: 'approval', target: 'end', branch: 'approve' },
    { id: 'd', source: 'approval', target: 'end', branch: 'reject' },
  ] };
  const id = randomUUID();
  store.saveWorkflow(id, 0, graph);
  const revisionId = store.publishWorkflow(id, 1).revisions[0].id;
  return { type: 'workflow.run.start', projectId, revisionId, requestId: randomUUID(), input: 'Проверить example.ts' } as const;
}

function publishReviewRetry(store: Store, profile: string, withIntermediate = false) {
  const command = publish(store, profile, 'verdict');
  const previous = store.workflowRevision(command.revisionId);
  const graph = previous.graph;
  const reviewer = graph.nodes.find(node => node.id === 'agent')!;
  reviewer.reviewRetry = { maxAttempts: 3, reworkNodeId: 'writer' };
  graph.nodes.push({ ...reviewer, id: 'writer', label: 'Автор', detail: 'Перепиши текст.', resultFormat: 'text', reviewRetry: undefined });
  graph.edges.find(edge => edge.id === 'a')!.target = 'writer';
  if (withIntermediate) {
    graph.nodes.push({ ...graph.nodes.at(-1)!, id: 'formatter', label: 'Оформитель', detail: 'Оформи текст.' });
    graph.edges.push({ id: 'format', source: 'writer', target: 'formatter', branch: 'next' });
  }
  graph.edges.push({ id: 'review', source: withIntermediate ? 'formatter' : 'writer', target: reviewer.id, branch: 'next' });
  const id = randomUUID();
  store.saveWorkflow(id, 0, graph);
  return { ...command, revisionId: store.publishWorkflow(id, 1).revisions[0].id };
}

test('reviewers sharing an author keep separate rounds and apply the verdict that caused each return', async t => {
  const profile = fixture(t);
  const store = new Store(join(profile, 'state.sqlite'));
  const command = publishReviewRetry(store, profile);
  const graph = store.workflowRevision(command.revisionId).graph;
  const editor = graph.nodes.find(node => node.id === 'agent')!;
  editor.reviewRetry = { maxAttempts: 2, reworkNodeId: 'writer' };
  graph.nodes.push({ ...editor, id: 'proofreader', label: 'Корректор', detail: 'Проверь грамотность.' });
  graph.edges.find(edge => edge.id === 'b')!.target = 'proofreader';
  graph.edges.push({ id: 'proofread', source: 'proofreader', target: 'approval', branch: 'next' });
  const definitionId = randomUUID();
  store.saveWorkflow(definitionId, 0, graph);
  const revision = store.publishWorkflow(definitionId, 1).revisions[0];
  store.close();
  const v = (result: 'PASS' | 'FAIL', summary: string) => JSON.stringify({ ...verdict, verdict: result, summary });
  const edit1 = v('FAIL', 'Первая редакторская правка');
  const proof1 = v('FAIL', 'Поправить орфографию');
  const edit3 = v('FAIL', 'Редакторская правка новой версии');
  const proof2 = v('PASS', 'Вычитка завершена');
  const outputs = ['Черновик 1', edit1, 'Черновик 2', v('PASS', 'Принято 2'), proof1, 'Черновик 3', edit3,
    'Черновик 4', v('PASS', 'Принято 4'), proof2];
  const messages: string[] = [];
  const release = Promise.withResolvers<void>();
  const open = () => new Core(profile, async () => ({
    prompt: async (message, onText) => {
      const output = outputs[messages.length];
      messages.push(message);
      if (output === proof1) await release.promise;
      onText(output);
      return { status: 'succeeded' };
    },
    abort: async () => {}, close: async () => {},
  }), () => {});
  let core = open();
  try {
    const initial = run(await core.handle({ ...command, revisionId: revision.id }));
    for (let attempt = 0; messages.length < 5 && attempt < 100; attempt++) await setTimeout(10);
    assert.equal(messages.length, 5);
    const active = run(await core.handle({ type: 'workflow.run.get', runId: initial.id }));
    await core.handle({ type: 'workflow.run.control', runId: initial.id, action: 'pause',
      expectedVersion: active.controlVersion, requestId: randomUUID() });
    release.resolve();
    const paused = await waitFor(core, initial.id, 'paused');
    await core.close();
    core = open();
    await core.handle({ type: 'workflow.run.control', runId: initial.id, action: 'resume',
      expectedVersion: paused.controlVersion, requestId: randomUUID() });
    const waiting = await waitFor(core, initial.id, 'waiting_approval');
    assert.deepEqual(waiting.activations.map(step => step.nodeId), ['start', 'writer', 'agent', 'writer', 'agent',
      'proofreader', 'writer', 'agent', 'writer', 'agent', 'proofreader', 'approval']);
    const contexts = messages.map(message => message.split('\n').map(line => line.trim()).find(line => line.startsWith('{"round":')))
      .map(line => line && JSON.parse(line));
    const context = (round: number, draft: string, review?: string) => ({ round, maxAttempts: 2, draft, ...(review ? { review } : {}) });
    assert.deepEqual(contexts, [undefined, context(1, 'Черновик 1'), context(2, 'Черновик 1', edit1),
      context(2, 'Черновик 2'), context(1, 'Черновик 2'), context(2, 'Черновик 2', proof1),
      context(1, 'Черновик 3'), context(2, 'Черновик 3', edit3), context(2, 'Черновик 4'), context(2, 'Черновик 4')]);
    assert.equal(waiting.approvals[0].evidence.text, `Текст для решения:\nЧерновик 4\n\nВердикт редактора:\n${proof2}`);
  } finally {
    release.resolve();
    await core.close();
  }
});

test('review retry returns to an earlier author and carries each intermediate result to the next step', async t => {
  const profile = fixture(t);
  const store = new Store(join(profile, 'state.sqlite'));
  const command = publishReviewRetry(store, profile, true);
  store.close();
  const firstReview = JSON.stringify({ ...verdict, verdict: 'FAIL', summary: 'Сократи концовку.' });
  const finalReview = JSON.stringify({ ...verdict, verdict: 'PASS' });
  const responses = ['Черновик 1', 'Оформленный черновик 1', firstReview,
    'Черновик 2', 'Оформленный черновик 2', finalReview];
  const messages: string[] = [];
  const core = new Core(profile, async () => ({
    prompt: async (message, onText) => {
      const output = responses[messages.length];
      messages.push(message);
      onText(output);
      return { status: 'succeeded' };
    },
    abort: async () => {}, close: async () => {},
  }), () => {});
  try {
    const initial = run(await core.handle(command));
    const waiting = await waitFor(core, initial.id, 'waiting_approval');
    assert.deepEqual(waiting.activations.map(step => step.nodeId),
      ['start', 'writer', 'formatter', 'agent', 'writer', 'formatter', 'agent', 'approval']);
    const contexts = messages.map(message => message.split('\n').map(line => line.trim()).find(line => line.startsWith('{"round":')))
      .map(line => line && JSON.parse(line));
    assert.deepEqual(contexts, [undefined,
      { round: 1, maxAttempts: 3, draft: 'Черновик 1' },
      { round: 1, maxAttempts: 3, draft: 'Оформленный черновик 1' },
      { round: 2, maxAttempts: 3, draft: 'Оформленный черновик 1', review: firstReview },
      { round: 2, maxAttempts: 3, draft: 'Черновик 2' },
      { round: 2, maxAttempts: 3, draft: 'Оформленный черновик 2' },
    ]);
    assert.equal(waiting.approvals[0].evidence.text,
      `Текст для решения:\nОформленный черновик 2\n\nВердикт редактора:\n${finalReview}`);
  } finally { await core.close(); }
});

function run(value: DesktopValue): WorkflowRun {
  assert.ok('activations' in value);
  return value;
}

async function waitFor(core: Core, id: string, status: WorkflowRunStatus): Promise<WorkflowRun> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const current = run(await core.handle({ type: 'workflow.run.get', runId: id }));
    if (current.status === status) return current;
    await setTimeout(10);
  }
  assert.fail('Workflow did not reach expected state');
}

for (const terminalVerdict of ['PASS', 'FAIL', 'BLOCK'] as const) {
  test(`review retry hands off drafts and findings and forwards ${terminalVerdict} to the human gate`, async t => {
    const profile = fixture(t);
    const store = new Store(join(profile, 'state.sqlite'));
    const command = publishReviewRetry(store, profile);
    store.close();
    const verdicts = terminalVerdict === 'FAIL' ? ['FAIL', 'FAIL', 'FAIL']
      : terminalVerdict === 'PASS' ? ['FAIL', 'PASS'] : ['BLOCK'];
    const notices: string[] = [];
    const core = new Core(profile, async () => ({
      prompt: async (message, onText) => {
        notices.push(message);
        const round = Math.ceil(notices.length / 2);
        onText(notices.length % 2 ? `Черновик ${round}.`
          : JSON.stringify({ ...verdict, verdict: verdicts[round - 1], summary: `Правка ${round}.` }));
        return { status: 'succeeded' };
      },
      abort: async () => {}, close: async () => {},
    }), () => {});
    try {
      const initial = run(await core.handle(command));
      const finished = await waitFor(core, initial.id, 'waiting_approval');
      assert.equal(notices.length, verdicts.length * 2);
      assert.doesNotMatch(notices[0], /Черновик 0/);
      for (let round = 1; round <= verdicts.length; round++) {
        assert.ok(notices[2 * round - 1].includes(`Черновик ${round}.`));
        if (round > 1) {
          assert.ok(notices[2 * round - 2].includes(`Черновик ${round - 1}.`));
          assert.ok(notices[2 * round - 2].includes(`Правка ${round - 1}.`));
        }
      }
      const reviews = finished.activations.filter(step => step.nodeId === 'agent');
      assert.deepEqual(reviews.map(step => step.visitNumber ?? 1), verdicts.map((_, index) => index + 1));
      const final = reviews.at(-1)!;
      const gate = finished.approvals[0];
      assert.equal(gate.status, 'pending');
      assert.deepEqual(gate.evidence, { kind: 'agent_text', turnId: final.turnId,
        text: `Текст для решения:\nЧерновик ${verdicts.length}.\n\nВердикт редактора:\n${final.text}` });
      assert.deepEqual(await core.handle(command), finished);
    } finally { await core.close(); }
  });
}

test('a known technical failure retains the original review context through manual retry from pause', async t => {
  const profile = fixture(t);
  const store = new Store(join(profile, 'state.sqlite'));
  const command = publishReviewRetry(store, profile);
  store.close();
  const notices: string[] = [];
  const releaseFailure = Promise.withResolvers<void>();
  const core = new Core(profile, async () => ({
    prompt: async (message, onText) => {
      notices.push(message);
      if (notices.length === 2) {
        await releaseFailure.promise;
        return { status: 'failed', error: 'Ошибка сервиса Pi.' };
      }
      onText(notices.length === 1 ? 'Исходный черновик.' : JSON.stringify({ ...verdict, verdict: 'PASS' }));
      return { status: 'succeeded' };
    },
    abort: async () => {}, close: async () => {},
  }), () => {});
  try {
    const initial = run(await core.handle(command));
    for (let attempt = 0; notices.length < 2 && attempt < 100; attempt++) await setTimeout(10);
    assert.equal(notices.length, 2);
    const active = run(await core.handle({ type: 'workflow.run.get', runId: initial.id }));
    await core.handle({ type: 'workflow.run.control', runId: initial.id, action: 'pause',
      expectedVersion: active.controlVersion, requestId: randomUUID() });
    releaseFailure.resolve();
    const failed = await waitFor(core, initial.id, 'failed');
    const review = failed.activations.find(step => step.nodeId === 'agent')!;
    assert.ok(review.canRetry);
    assert.equal(notices.length, 2);
    await core.handle({ type: 'workflow.activation.retry', runId: initial.id, activationId: review.id,
      requestId: randomUUID(), expectedAttempt: 1 });
    const paused = await waitFor(core, initial.id, 'paused');
    assert.equal(notices.length, 2);
    await core.handle({ type: 'workflow.run.control', runId: initial.id, action: 'resume',
      expectedVersion: paused.controlVersion, requestId: randomUUID() });
    const waiting = await waitFor(core, initial.id, 'waiting_approval');
    assert.equal(notices.length, 3);
    assert.equal(notices[2], notices[1]);
    const repeated = waiting.activations.filter(step => step.nodeId === 'agent');
    assert.equal(repeated.length, 1);
    assert.deepEqual(repeated[0].attempts?.map(a => a.status), ['failed', 'succeeded']);
  } finally {
    releaseFailure.resolve();
    await core.close();
  }
});

test('Core projects the validated verdict and hashes the original assistant text through restart', async (t) => {
  const profile = fixture(t);
  const store = new Store(join(profile, 'state.sqlite'));
  const command = publish(store, profile, 'verdict');
  store.close();
  const output = `  ${JSON.stringify(verdict, null, 2)}\r\n`;
  const core = new Core(profile, async ({ agent }) => ({
    prompt: async (message, onText) => {
      assert.equal(agent?.instructions, 'Закреплённая инструкция.');
      assert.ok(message.includes(command.input));
      assert.match(message, /JSON-значение/);
      assert.match(message, /PASS, FAIL или BLOCK/);
      onText(output);
      return { status: 'succeeded' };
    },
    abort: async () => {}, close: async () => {},
  }), () => {});
  let waiting: WorkflowRun;
  try {
    const initial = run(await core.handle(command));
    waiting = await waitFor(core, initial.id, 'waiting_approval');
    const activation = waiting.activations[1];
    assert.equal(activation.resultFormat, 'verdict');
    assert.deepEqual(activation.result, { format: 'verdict', value: verdict });
    assert.equal(activation.text, output);
    const approval = waiting.approvals[0];
    assert.deepEqual(approval.evidence, { kind: 'agent_text', text: output, turnId: activation.turnId });
    const expectedHash = createHash('sha256').update(JSON.stringify({ revisionId: command.revisionId, runId: waiting.id,
      activationId: approval.activationId, question: approval.question, evidence: approval.evidence })).digest('hex');
    assert.equal(approval.evidenceHash, expectedHash);
  } finally {
    await core.close();
  }
  const reopened = new Core(profile, async () => { assert.fail('Structured result replayed the agent'); }, () => {});
  try {
    assert.deepEqual(await reopened.handle({ type: 'workflow.run.get', runId: waiting.id }), waiting);
  } finally {
    await reopened.close();
  }
});

test('invalid structured response stops the workflow while preserving the original linked chat and attempt', async (t) => {
  const profile = fixture(t);
  const store = new Store(join(profile, 'state.sqlite'));
  const command = publish(store, profile, 'json');
  store.close();
  const output = '```json\n{"partial":true}\n```';
  let prompts = 0;
  const core = new Core(profile, async () => ({
    prompt: async (message, onText) => {
      prompts++;
      assert.match(message, /JSON-значение/);
      assert.doesNotMatch(message, /PASS, FAIL или BLOCK/);
      onText(output);
      return { status: 'succeeded' };
    },
    abort: async () => {}, close: async () => {},
  }), () => {});
  try {
    const initial = run(await core.handle(command));
    const failed = await waitFor(core, initial.id, 'failed');
    const activation = failed.activations[1];
    assert.equal(activation.resultFormat, 'json');
    assert.equal(activation.result, undefined);
    assert.equal(activation.status, 'failed');
    assert.equal(failed.approvals.length, 0);
    assert.ok(activation.conversationId);
    const chat = await core.handle({ type: 'snapshot', conversationId: activation.conversationId });
    assert.ok('turns' in chat);
    assert.equal(chat.turns[0].text, output);
    assert.deepEqual(await core.handle(command), failed);
    assert.ok(activation.resultRecovery?.kind === 'invalid_format');
    const body = '  {"partial":true}\r\n';
    const correction = { type: 'workflow.activation.correctResult', runId: failed.id, activationId: activation.id,
      requestId: randomUUID(), expectedTurnId: activation.resultRecovery.turnId, expectedVersion: failed.controlVersion,
      evidenceHash: activation.resultRecovery.evidenceHash, body } as const;
    await assert.rejects(() => core.handle({ ...correction, body: 'still invalid' }), /JSON/);
    await assert.rejects(() => core.handle({ ...correction, evidenceHash: '0'.repeat(64) }), /изменился|устарел/);
    await core.handle(correction);
    const resumed = await waitFor(core, initial.id, 'waiting_approval');
    const changed = resumed.activations[1];
    assert.equal(changed.turnId, activation.turnId);
    assert.equal(changed.text, output);
    assert.equal(changed.correctedResult, body);
    assert.deepEqual(changed.result, { format: 'json', value: { partial: true } });
    assert.deepEqual(resumed.approvals[0].evidence, { kind: 'agent_text', text: body, turnId: activation.turnId });
    assert.deepEqual(await core.handle(correction), resumed);
    await assert.rejects(() => core.handle({ ...correction, body: '{}' }), /Конфликт requestId/);
    assert.equal(prompts, 1);
  } finally {
    await core.close();
  }
});

for (const value of ['FAIL', 'BLOCK'] as const) {
  test(`required PASS stops after ${value} and only FAIL can be accepted as partial`, async t => {
    const profile = fixture(t);
    const store = new Store(join(profile, 'state.sqlite'));
    const command = publish(store, profile, 'verdict', true);
    store.close();
    let prompts = 0;
    const open = async () => ({ prompt: async (_message: string, onText: (delta: string) => void) => {
      prompts++;
      onText(JSON.stringify({ ...verdict, verdict: value }));
      return { status: 'succeeded' as const };
    }, abort: async () => {}, close: async () => {} });
    const core = new Core(profile, open, () => undefined);
    let accepted: WorkflowRun | undefined;
    try {
      const { id } = run(await core.handle(command));
      const stopped = await waitFor(core, id, 'failed');
      assert.equal(stopped.activations.length, 2);
      assert.equal(stopped.approvals.length, 0);
      const step = stopped.activations[1];
      assert.deepEqual(step.result, { format: 'verdict', value: { ...verdict, verdict: value } });
      assert.equal(step.resultRecovery?.kind, value === 'FAIL' ? 'review_fail' : undefined);
      const request = { type: 'workflow.activation.acceptPartial', runId: stopped.id, activationId: step.id,
        expectedTurnId: step.turnId!, expectedVersion: stopped.controlVersion, evidenceHash: step.resultRecovery?.evidenceHash ?? '0'.repeat(64),
        requestId: randomUUID() } as const;
      if (value === 'BLOCK') await assert.rejects(() => core.handle(request), /недоступно|изменил/);
      else {
        accepted = run(await core.handle(request));
        assert.equal(accepted.status, 'accepted_partial');
        assert.equal(accepted.activations.length, 2);
        assert.equal(accepted.approvals.length, 0);
        assert.equal(accepted.partialAcceptance?.turnId, step.turnId);
        assert.equal(accepted.partialAcceptance?.evidenceHash, request.evidenceHash);
        assert.deepEqual(await core.handle(request), accepted);
        await assert.rejects(() => core.handle({ ...request, requestId: randomUUID() }), /недоступно|изменил/);
      }
      assert.equal(prompts, 1);
    } finally { await core.close(); }
    if (accepted) {
      const reopened = new Core(profile, open, () => undefined);
      try {
        assert.deepEqual(await reopened.handle({ type: 'workflow.run.get', runId: accepted.id }), accepted);
        assert.equal(prompts, 1);
      } finally { await reopened.close(); }
    }
  });
}
