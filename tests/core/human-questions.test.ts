import assert from 'node:assert/strict';
import { dropChatGroupSchema } from './chat-group-migration-fixture';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { ASK_HUMAN_CAPABILITY, isDesktopRequest, type AgentDefinition, type AgentSettings, type Conversation, type Project } from '../../packages/contracts';
import { MAX_HUMAN_ANSWER_LENGTH, MAX_HUMAN_QUESTION_LENGTH, type HumanQuestion, type HumanQuestionsRequest } from '../../packages/contracts/human-questions';
import type { WorkflowGraph } from '../../packages/contracts/workflow';
import { Core } from '../../packages/core/core';
import { CORE_SCHEMA_VERSION, Store } from '../../packages/core/store';
import type { PiHumanQuestionDecision, PiHumanQuestionOutcome, PiTurnResult } from '../../packages/pi-adapter/src';

const questionText = 'Какой вариант проверки использовать?';
const answerText = 'Сначала\tвариант А.\nПотом вариант Б.';
const settings: AgentSettings = {
  name: 'Уточняющий', description: '', avatar: 'grid', avatarTone: 'iris', model: 'default', thinking: 'default',
  instructions: '', piTools: ['read', ASK_HUMAN_CAPABILITY], mcpTools: [],
};
type DecisionRequest = Extract<HumanQuestionsRequest, { type: 'human.question.decide' }>;

function fixture(t: TestContext): string {
  const tmp = realpathSync(tmpdir());
  const directory = mkdtempSync(join(tmp, 'pi-pa-human-questions-'));
  t.after(() => {
    const resolved = realpathSync(directory);
    assert.equal(dirname(resolved), tmp);
    rmSync(resolved, { recursive: true, force: true, maxRetries: 3 });
  });
  return directory;
}

async function seed(core: Core, root: string) {
  const project = await core.handle({ type: 'project.create', root }) as Project;
  const agent = await core.handle({ type: 'agent.save', id: randomUUID(), expectedVersion: 0, settings }) as AgentDefinition;
  const published = await core.handle({ type: 'agent.publish', id: agent.id, expectedVersion: agent.draftVersion }) as AgentDefinition;
  const agentRevisionId = published.revisions[0].id;
  const chat = await core.handle({ type: 'conversation.create', projectId: project.id, agentRevisionId }) as Conversation;
  return { project, chat, agentRevisionId };
}

function decision(question: Pick<HumanQuestion, 'id' | 'conversationId' | 'version'>,
  answer: DecisionRequest['decision'] = { kind: 'answer', text: answerText }): DecisionRequest {
  return { type: 'human.question.decide', questionId: question.id, conversationId: question.conversationId,
    expectedVersion: question.version, requestId: randomUUID(), decision: answer };
}

async function list(core: Core, filter: { projectId?: string; conversationId?: string } = {}) {
  const current = await core.handle({ type: 'human.questions.list', ...filter });
  assert.ok('kind' in current && current.kind === 'human_questions');
  return current.questions;
}

async function find(core: Core, conversationId: string, status: HumanQuestion['status'], notId?: string): Promise<HumanQuestion> {
  for (let attempt = 0; attempt < 160; attempt++) {
    const question = (await list(core, { conversationId })).find(item => item.status === status && item.id !== notId);
    if (question) return question;
    await wait(10);
  }
  assert.fail('Question did not reach ' + status);
}

async function send(core: Core, conversationId: string) {
  return core.handle({ type: 'turn.send', conversationId, requestId: randomUUID(), message: 'Уточни входные данные.' });
}

test('only the exact active question records intent before a single adapter write and survives restart', async t => {
  const profile = fixture(t);
  const completion = Promise.withResolvers<PiHumanQuestionOutcome>();
  const prompt = Promise.withResolvers<PiTurnResult>();
  const replies: PiHumanQuestionDecision[] = [];
  let opened = 0;
  const core = new Core(profile, async ({ onHumanQuestion }) => {
    opened++;
    assert.ok(onHumanQuestion);
    return {
      prompt: async () => {
        onHumanQuestion({ toolCallId: 'approved-tool', question: questionText, timeoutMs: 2000, completion: completion.promise,
          respond(value) {
            const db = new DatabaseSync(join(profile, 'state.sqlite'), { readOnly: true });
            try {
              const row = db.prepare('SELECT status, decision_kind AS decisionKind, answer FROM human_questions').get();
              assert.equal(row?.status, 'delivering');
              assert.equal(row?.decisionKind, 'answer');
              assert.equal(row?.answer, answerText);
            } finally { db.close(); }
            replies.push(value);
            return true;
          } });
        onHumanQuestion({ toolCallId: 'overlapping-tool', question: 'Лишний вопрос?', timeoutMs: 2000, completion: completion.promise,
          respond: () => { assert.fail('An overlapping question must never receive a response'); } });
        return prompt.promise;
      },
      abort: async () => {},
      close: async () => { completion.resolve('unknown'); prompt.resolve({ status: 'cancelled' }); },
    };
  }, () => {});

  let request: DecisionRequest;
  let delivered: HumanQuestion;
  try {
    const { project, chat } = await seed(core, profile);
    const turn = await send(core, chat.id);
    assert.ok('status' in turn && 'id' in turn);
    const pending = await find(core, chat.id, 'pending');
    assert.equal(pending.question, questionText);
    assert.equal(pending.projectId, project.id);
    assert.equal(pending.conversationId, chat.id);
    assert.equal(pending.turnId, turn.id);
    assert.equal(pending.version, 1);
    assert.equal((await list(core, { projectId: project.id })).length, 1);
    assert.deepEqual(await list(core, { projectId: randomUUID(), conversationId: chat.id }), []);
    assert.deepEqual(await list(core, { conversationId: randomUUID() }), []);
    request = decision(pending);
    assert.equal(isDesktopRequest(request), true);
    assert.equal(isDesktopRequest({ ...request, decision: { kind: 'answer', text: 'a\x1b' } }), false);
    await assert.rejects(core.handle({ ...request, decision: { kind: 'answer', text: 'a\x1b' } }), /Некорректное решение/);
    await assert.rejects(core.handle({ ...request, expectedVersion: 2 }), /Вопрос Pi изменился/);
    await assert.rejects(core.handle({ ...request, conversationId: randomUUID() }), /не найден в этом чате/);
    assert.equal(replies.length, 0);

    const accepted = await core.handle(request);
    assert.ok('kind' in accepted && accepted.kind === 'human_question' && accepted.question.status === 'delivering');
    assert.equal(accepted.question.version, 2);
    assert.deepEqual(await core.handle(request), accepted);
    await assert.rejects(core.handle({ ...request, decision: { kind: 'cancel' } }), /Конфликт requestId/);
    assert.deepEqual(replies, [{ kind: 'answer', text: answerText }]);
    completion.resolve('answered');
    delivered = await find(core, chat.id, 'answered');
    assert.equal(delivered.version, 3);
    assert.deepEqual(delivered.decision, { kind: 'answer', text: answerText });
    prompt.resolve({ status: 'succeeded' });
  } finally { await core.close(); }

  const reopened = new Core(profile, async () => { assert.fail('A question replay must not start Pi'); }, () => {});
  try {
    assert.deepEqual(await reopened.handle(request), { kind: 'human_question', question: delivered });
    assert.deepEqual(await list(reopened), [delivered]);
    assert.equal(opened, 1);
  } finally { await reopened.close(); }
});

test('deliberately dismissing a question differs from aborting its parent turn', async t => {
  const profile = fixture(t);
  const calls: { completion: ReturnType<typeof Promise.withResolvers<PiHumanQuestionOutcome>>;
    done: ReturnType<typeof Promise.withResolvers<PiTurnResult>> }[] = [];
  const replies: PiHumanQuestionDecision[] = [];
  let aborts = 0;
  const core = new Core(profile, async ({ onHumanQuestion }) => ({
    prompt: async () => {
      const call = { completion: Promise.withResolvers<PiHumanQuestionOutcome>(), done: Promise.withResolvers<PiTurnResult>() };
      calls.push(call);
      onHumanQuestion?.({ toolCallId: 'session-local-question', question: questionText, timeoutMs: 2000, completion: call.completion.promise,
        respond(value) { replies.push(value); return true; } });
      return call.done.promise;
    },
    abort: async () => { aborts++; calls.at(-1)?.completion.resolve('cancelled'); calls.at(-1)?.done.resolve({ status: 'cancelled' }); },
    close: async () => { calls.at(-1)?.completion.resolve('unknown'); calls.at(-1)?.done.resolve({ status: 'cancelled' }); },
  }), () => {});
  try {
    const { chat } = await seed(core, profile);
    await send(core, chat.id);
    const initial = await find(core, chat.id, 'pending');
    const dismiss = decision(initial, { kind: 'cancel' });
    await core.handle(dismiss);
    assert.deepEqual(replies, [{ kind: 'dismiss' }]);
    assert.equal(aborts, 0);
    calls[0].completion.resolve('dismissed');
    const cancelled = await find(core, chat.id, 'cancelled');
    assert.deepEqual(cancelled.decision, { kind: 'cancel' });
    calls[0].done.resolve({ status: 'succeeded' });

    await send(core, chat.id);
    const next = await find(core, chat.id, 'pending', initial.id);
    assert.notEqual(next.turnId, initial.turnId);
    await core.handle({ type: 'turn.abort', conversationId: chat.id, turnId: next.turnId });
    const stopped = await find(core, chat.id, 'cancelled', initial.id);
    assert.equal(stopped.decision, undefined);
    assert.equal(aborts, 1);
    assert.deepEqual(replies, [{ kind: 'dismiss' }]);
    await assert.rejects(core.handle(decision(next)), /Вопрос Pi изменился/);
  } finally { await core.close(); }
});

test('local timeout closes the offer and refuses a late answer before dispatch', async t => {
  const profile = fixture(t);
  const completion = Promise.withResolvers<PiHumanQuestionOutcome>();
  const prompt = Promise.withResolvers<PiTurnResult>();
  let writes = 0;
  const core = new Core(profile, async ({ onHumanQuestion }) => ({
    prompt: async () => {
      onHumanQuestion?.({ toolCallId: 'timed-out-tool', question: questionText, timeoutMs: 45, completion: completion.promise,
        respond: () => { writes++; return true; } });
      return prompt.promise;
    },
    abort: async () => {},
    close: async () => { completion.resolve('unknown'); prompt.resolve({ status: 'cancelled' }); },
  }), () => {});
  try {
    const { chat } = await seed(core, profile);
    await send(core, chat.id);
    const expired = await find(core, chat.id, 'expired');
    assert.equal(expired.decision, undefined);
    await assert.rejects(core.handle({ ...decision(expired), expectedVersion: 1 }), /Вопрос Pi изменился/);
    assert.equal(writes, 0);
    completion.resolve('expired');
    prompt.resolve({ status: 'succeeded' });
  } finally { await core.close(); }
});

test('aborting after dispatch without matching answer evidence preserves the decision as unknown', async t => {
  const profile = fixture(t);
  const completion = Promise.withResolvers<PiHumanQuestionOutcome>();
  const prompt = Promise.withResolvers<PiTurnResult>();
  const writes: PiHumanQuestionDecision[] = [];
  const core = new Core(profile, async ({ onHumanQuestion }) => ({
    prompt: async () => {
      onHumanQuestion?.({ toolCallId: 'aborted-delivery', question: questionText, timeoutMs: 2000, completion: completion.promise,
        respond: value => { writes.push(value); return true; } });
      return prompt.promise;
    },
    abort: async () => { completion.resolve('cancelled'); prompt.resolve({ status: 'cancelled' }); },
    close: async () => { completion.resolve('unknown'); prompt.resolve({ status: 'cancelled' }); },
  }), () => {});
  try {
    const { chat } = await seed(core, profile);
    await send(core, chat.id);
    const pending = await find(core, chat.id, 'pending');
    const request = decision(pending);
    await core.handle(request);
    await core.handle({ type: 'turn.abort', conversationId: chat.id, turnId: pending.turnId });
    const unknown = await find(core, chat.id, 'unknown');
    assert.deepEqual(unknown.decision, request.decision);
    assert.deepEqual(await core.handle(request), { kind: 'human_question', question: unknown });
    assert.deepEqual(writes, [{ kind: 'answer', text: answerText }]);
  } finally { await core.close(); }
});

test('a disconnect after dispatch is unknown, and a v15 upgrade preserves the pinned conversation', async t => {
  const profile = fixture(t);
  const filename = join(profile, 'state.sqlite');
  const first = new Store(filename);
  const project = first.project(profile, 'Проект');
  const id = randomUUID();
  first.saveAgent(id, 0, settings);
  const revision = first.publishAgent(id, 1).revisions[0].id;
  const chat = first.newConversation(project.id, revision);
  first.close();
  const v15 = new DatabaseSync(filename);
  try {
    v15.exec(`${dropChatGroupSchema}DROP TABLE artifacts; DROP TABLE artifact_blobs;
      DROP TABLE mcp_invocations; DROP TABLE mcp_grants;
      DROP TABLE workflow_check_executions; DROP TABLE workflow_check_authorizations;
      DROP INDEX workflow_check_run_approval; ALTER TABLE workflow_runs DROP COLUMN check_approval_id;
      DROP TABLE human_questions; PRAGMA user_version = 15;`);
  }
  finally { v15.close(); }
  const store = new Store(filename);
  assert.equal(store.conversation(chat.id).agentRevisionId, revision);
  const create = (conversationId: string, text: string) => {
    const { turn } = store.enqueue(conversationId, randomUUID(), text);
    store.state(turn.id, 'running');
    store.intent(turn.id);
    const scope = { projectId: project.id, conversationId, turnId: turn.id };
    assert.equal(store.humanQuestions.register(scope, randomUUID(), 'a'.repeat(MAX_HUMAN_QUESTION_LENGTH + 1), 2000), undefined);
    return store.humanQuestions.register(scope, randomUUID(), questionText, 2000);
  };
  const pending = create(chat.id, 'Dispatched and disconnected');
  assert.ok(pending);
  const stillPending = create(store.newConversation(project.id, revision).id, 'Undecided question');
  assert.ok(stillPending);
  const request = decision(pending);
  assert.equal(store.humanQuestions.decide(request, () => true).question.status, 'delivering');
  store.close();

  const core = new Core(profile, async () => { assert.fail('Unknown response must not be replayed'); }, () => {});
  try {
    const recorded = await core.handle(request);
    assert.ok('kind' in recorded && recorded.kind === 'human_question');
    assert.equal(recorded.question.status, 'unknown');
    assert.deepEqual(recorded.question.decision, request.decision);
    assert.equal(recorded.question.version, 3);
    assert.equal((await list(core)).find(item => item.id === stillPending.id)?.status, 'expired');
    assert.deepEqual(await core.handle(request), recorded);
    await assert.rejects(core.handle({ ...request, requestId: randomUUID() }), /Вопрос Pi изменился/);
  } finally { await core.close(); }
  const migrated = new DatabaseSync(filename, { readOnly: true });
  try {
    assert.equal(migrated.prepare('PRAGMA user_version').get()?.user_version, CORE_SCHEMA_VERSION);
    assert.deepEqual(migrated.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { migrated.close(); }
});

for (const initial of ['unknown', 'expired'] as const) {
  test(`continues an interrupted ${initial} question in a new scoped chat exactly once`, async t => {
    const profile = fixture(t);
    const store = new Store(join(profile, 'state.sqlite'));
    const project = store.project(profile, 'Проект');
    const agent = store.saveAgent(randomUUID(), 0, settings);
    const revision = store.publishAgent(agent.id, agent.draftVersion).revisions[0];
    const chat = store.newConversation(project.id, revision.id);
    const configuration = store.configureConversation(chat.id, 0, 'fixture/model', 'high').config;
    assert.ok(configuration);
    const { turn } = store.enqueue(chat.id, randomUUID(), 'Исходная задача');
    store.state(turn.id, 'running');
    store.intent(turn.id);
    const pending = store.humanQuestions.register({ projectId: project.id, conversationId: chat.id, turnId: turn.id },
      'interrupted-tool', questionText, 2_000);
    assert.ok(pending);
    if (initial === 'unknown') store.humanQuestions.decide(decision(pending), () => true);
    store.close();

    const messages: string[] = [];
    const core = new Core(profile, async options => {
      assert.deepEqual(options.agent, revision.settings);
      assert.deepEqual(options.configuration, { model: configuration.model, thinking: configuration.thinking });
      return {
        appliedConfiguration: options.configuration,
        prompt: async message => { messages.push(message); return { status: 'succeeded' }; },
        close: async () => {}, abort: async () => {},
      };
    }, () => {});
    let destination: HumanQuestion['continuation'];
    let request: Extract<HumanQuestionsRequest, { type: 'human.question.continue' }>;
    try {
      const question = await find(core, chat.id, initial);
      assert.equal(question.canContinue, true);
      request = { type: 'human.question.continue', conversationId: chat.id, questionId: question.id,
        expectedVersion: question.version, requestId: randomUUID(), ...(initial === 'expired' ? { answer: answerText } : {}) };
      assert.equal(isDesktopRequest(request), true);
      await assert.rejects(() => core.handle({ ...request, conversationId: randomUUID() }), /не найден в этом чате/);
      await assert.rejects(() => core.handle({ ...request, expectedVersion: request.expectedVersion - 1 }), /изменился/);
      const continued = await core.handle(request);
      assert.ok('kind' in continued && continued.kind === 'human_question');
      destination = continued.question.continuation;
      assert.ok(destination && destination.conversationId !== chat.id);
      assert.equal(continued.question.canContinue, undefined);
      assert.equal(continued.question.status, initial);
      assert.deepEqual(await core.handle(request), continued);
      await assert.rejects(() => core.handle({ ...request, requestId: randomUUID() }), /уже продолжен/);
      const snapshot = await core.handle({ type: 'snapshot' });
      assert.ok('conversations' in snapshot);
      assert.equal(snapshot.conversations.length, 2);
      assert.equal(snapshot.conversations.find(item => item.id === destination?.conversationId)?.agentRevisionId, revision.id);
      assert.equal(snapshot.turns.find(item => item.id === turn.id)?.status, 'interrupted');
      assert.equal(snapshot.turns.find(item => item.id === destination?.turnId)?.conversationId, destination.conversationId);
      for (let count = 0; count < 100 && !messages.length; count++) await wait(10);
      assert.equal(messages.length, 1);
      assert.ok(messages[0].includes(JSON.stringify({ question: questionText, answer: answerText })));
    } finally { await core.close(); }

    const reopened = new Core(profile, async () => { assert.fail('Continuation replay opened another Pi session'); }, () => {});
    try {
      const replay = await reopened.handle(request!);
      assert.ok('kind' in replay && replay.kind === 'human_question');
      assert.deepEqual(replay.question.continuation, destination);
    } finally { await reopened.close(); }
  });
}

test('ordinary Windows chats and opted-in workflow agents can ask questions', { timeout: 10000 }, async t => {
  const profile = fixture(t);
  const opened = Promise.withResolvers<boolean>();
  const workflow = Promise.withResolvers<boolean>();
  let calls = 0;
  const core = new Core(profile, async ({ onHumanQuestion }) => ({
    prompt: async () => {
      calls++;
      (calls === 1 ? opened : workflow).resolve(typeof onHumanQuestion === 'function');
      return { status: 'succeeded' };
    },
    abort: async () => {}, close: async () => {},
  }), () => {});
  try {
    const { project, agentRevisionId } = await seed(core, profile);
    const chat = await core.handle({ type: 'conversation.create', projectId: project.id }) as Conversation;
    await send(core, chat.id);
    assert.equal(await opened.promise, process.platform === 'win32');
    assert.equal(calls, 1);
    assert.deepEqual(await list(core), []);
    const graph: WorkflowGraph = {
      name: 'Сценарий с вопросом',
      nodes: [
        { id: 'start', kind: 'start', label: 'Начало', position: { x: 0, y: 0 }, detail: '' },
        { id: 'agent', kind: 'agent', label: 'Агент', position: { x: 1, y: 0 }, detail: 'Задай вопрос.', agentRevisionId },
        { id: 'end', kind: 'end', label: 'Финиш', position: { x: 2, y: 0 }, detail: '' },
      ],
      edges: [{ id: 'a', source: 'start', target: 'agent', branch: 'next' }, { id: 'b', source: 'agent', target: 'end', branch: 'next' }],
    };
    const workflowId = randomUUID();
    await core.handle({ type: 'workflow.save', id: workflowId, expectedVersion: 0, graph });
    const published = await core.handle({ type: 'workflow.publish', id: workflowId, expectedVersion: 1 });
    assert.ok('revisions' in published);
    await core.handle({ type: 'workflow.run.start', projectId: project.id, revisionId: published.revisions[0].id,
      requestId: randomUUID(), input: '' });
    assert.equal(await workflow.promise, true);
    assert.equal(calls, 2);
    assert.equal(isDesktopRequest({ type: 'human.questions.list', projectId: 'not-an-id' }), false);
    assert.equal(isDesktopRequest({ ...decision({ id: randomUUID(), conversationId: chat.id, version: 1 }),
      decision: { kind: 'answer', text: 'x'.repeat(MAX_HUMAN_ANSWER_LENGTH + 1) } }), false);
  } finally { await core.close(); }
});
