import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate as immediate, setTimeout as wait } from 'node:timers/promises';
import {
  AGENT_PROJECT_TOOLS, ASK_HUMAN_CAPABILITY, BROWSER_INPUT_CAPABILITY, BROWSER_TOOL_CAPABILITY, SUBAGENT_CAPABILITY,
  type AgentDefinition, type AgentSettings, type Conversation, type Project, type Snapshot, type Turn,
} from '../../packages/contracts';
import type { WorkflowDefinition, WorkflowGraph } from '../../packages/contracts/workflow';
import type { BrowserBridge } from '../../packages/core/browser-bridge';
import { Core } from '../../packages/core/core';
import { Store } from '../../packages/core/store';
import type { PiTurnResult } from '../../packages/pi-adapter/src';
import { exchangeSubagentTool } from '../../packages/pi-adapter/src/subagent-channel';

const windowsOnly = { skip: process.platform !== 'win32', timeout: 15_000 };
const delegation = { skip: !['win32', 'darwin'].includes(process.platform), timeout: 15_000 };
const settings: AgentSettings = { name: 'Delegate', description: '', avatar: 'grid', avatarTone: 'iris',
  model: 'fixture/base', thinking: 'low', instructions: 'PRIVATE_PARENT_INSTRUCTIONS',
  piTools: [SUBAGENT_CAPABILITY], mcpTools: [] };
const override = { model: 'fixture/selected', thinking: 'high' };
type OpenOptions = Parameters<ConstructorParameters<typeof Core>[1]>[0];

function profile(t: TestContext): string {
  const tmp = realpathSync(tmpdir());
  const prefix = 'pi-pa-subagent-runtime-';
  const directory = mkdtempSync(join(tmp, prefix));
  t.after(() => {
    const target = realpathSync(directory);
    assert.equal(dirname(target), tmp);
    assert.ok(basename(target).startsWith(prefix));
    rmSync(target, { recursive: true, force: true, maxRetries: 3 });
  });
  return directory;
}

async function until<Value>(find: () => Value | undefined | Promise<Value | undefined>, label: string): Promise<Value> {
  for (let attempt = 0; attempt < 400; attempt++) {
    const value = await find();
    if (value !== undefined) return value;
    await wait(10);
  }
  assert.fail('Timed out waiting for ' + label);
}

function workspace(directory: string, browserBridge?: BrowserBridge) {
  const prompts = new Map<string, { options: OpenOptions; delta: (text: string) => void; complete(): void }>();
  const opens: string[] = [];
  const aborted: string[] = [];
  const closed: string[] = [];
  const core = new Core(directory, async options => {
    const conversationId = basename(options.sessionDir);
    opens.push(conversationId);
    let active: ReturnType<typeof Promise.withResolvers<PiTurnResult>> | undefined;
    return {
      appliedConfiguration: options.configuration,
      prompt(message, delta) {
        const prompt = Promise.withResolvers<PiTurnResult>();
        active = prompt;
        prompts.set(message, { options, delta, complete: () => prompt.resolve({ status: 'succeeded' }) });
        return prompt.promise;
      },
      async abort() {
        aborted.push(conversationId);
        active?.resolve({ status: 'cancelled' });
      },
      async close() {
        closed.push(conversationId);
        active?.resolve({ status: 'cancelled' });
      },
    };
  }, () => {}, async () => [{ id: override.model, name: 'Fixture model', thinking: true }], browserBridge);
  const snapshot = (conversationId?: string) => core.handle({ type: 'snapshot', conversationId }) as Promise<Snapshot>;
  const settled = (conversationId: string, status: Turn['status']) => until(async () =>
    (await snapshot(conversationId)).turns.find(turn => turn.status === status), `turn ${conversationId} ${status}`);
  const send = async (conversationId: string, message: string) => {
    const turn = await core.handle({ type: 'turn.send', conversationId, requestId: randomUUID(), message }) as Turn;
    return { turn, ...(await until(() => prompts.get(message), 'Pi prompt')) };
  };
  return { core, snapshot, settled, send, opens, aborted, closed, prompts };
}

async function createChat(core: Core, project: Project, agent?: AgentSettings): Promise<Conversation> {
  let agentRevisionId: string | undefined;
  if (agent) {
    const id = randomUUID();
    const draft = await core.handle({ type: 'agent.save', id, expectedVersion: 0, settings: agent }) as AgentDefinition;
    const published = await core.handle({ type: 'agent.publish', id, expectedVersion: draft.draftVersion }) as AgentDefinition;
    agentRevisionId = published.revisions[0].id;
  }
  return await core.handle({ type: 'conversation.create', projectId: project.id, agentRevisionId }) as Conversation;
}

test('Core grants delegation to a pinned agent and isolates the child on the real private pipe', windowsOnly, async t => {
  const directory = profile(t);
  const store = new Store(join(directory, 'state.sqlite'));
  let toolId: string;
  try {
    toolId = store.mcpCatalog.trust(randomUUID(), 'http://127.0.0.1:8000/mcp', { name: 'read_status',
      inputSchema: { type: 'object' }, annotations: { readOnlyHint: true, openWorldHint: false } }).id;
  } finally { store.close(); }
  const browserGrants: string[] = [];
  const app = workspace(directory, {
    async authorize(scope) {
      browserGrants.push(scope.conversationId);
      assert.equal(scope.allowInput, true);
      return { env: { PIPA_BROWSER_ENDPOINT: 'fixture-endpoint', PIPA_BROWSER_TOKEN: 'fixture-token' }, release() {} };
    },
    async close() {},
  });
  const { core, snapshot } = app;
  try {
    const project = await core.handle({ type: 'project.create', root: directory }) as Project;
    const plain = await createChat(core, project);
    const ordinary = await app.send(plain.id, 'Обычный чат');
    assert.ok(ordinary.options.subagent);
    ordinary.complete();
    await app.settled(plain.id, 'succeeded');

    const parent = await createChat(core, project, { ...settings, piTools: ['read', ...AGENT_PROJECT_TOOLS, BROWSER_TOOL_CAPABILITY,
      BROWSER_INPUT_CAPABILITY, ASK_HUMAN_CAPABILITY, SUBAGENT_CAPABILITY], mcpTools: [toolId] });
    await core.handle({ type: 'conversation.config', conversationId: parent.id, expectedVersion: 0, ...override });
    const parentPrompt = await app.send(parent.id, 'PRIVATE_PARENT_MESSAGE');
    const parentOptions = parentPrompt.options;
    const connection = parentOptions.subagent;
    assert.ok(connection && parentOptions.browser && parentOptions.onHumanQuestion);
    assert.notEqual(connection.token, ordinary.options.subagent.token);
    assert.ok(AGENT_PROJECT_TOOLS.every(tool => parentOptions.agent?.piTools.includes(tool)));
    assert.deepEqual(parentOptions.mcp?.tools.map(tool => tool.id), [toolId]);
    assert.deepEqual(parentOptions.configuration, override);
    parentPrompt.delta('PRIVATE_PARENT_RESULT');

    const task = '  Задание дочернему Pi\r\nСохранить пробелы.  ';
    const request = exchangeSubagentTool(connection, 'subagent-call-one', { task });
    const childPrompt = await until(() => app.prompts.get(task), 'exact child task');
    const childId = basename(childPrompt.options.sessionDir);
    assert.notEqual(childId, parent.id);
    const child = (await snapshot(childId)).conversations.find(chat => chat.id === childId);
    assert.ok(child?.managedSubagentId);
    assert.equal(child.projectId, project.id);
    assert.deepEqual(child.appliedConfig, { ...override, version: 1 });
    assert.deepEqual(childPrompt.options.configuration, override);
    assert.deepEqual(childPrompt.options.agent?.piTools, []);
    assert.deepEqual(childPrompt.options.agent?.mcpTools, []);
    assert.ok(!childPrompt.options.agent?.instructions.includes(settings.instructions));
    assert.equal(childPrompt.options.browser, undefined);
    assert.equal(childPrompt.options.mcp, undefined);
    assert.equal(childPrompt.options.onHumanQuestion, undefined);
    assert.equal(childPrompt.options.subagent, undefined);
    assert.deepEqual(browserGrants, [plain.id, parent.id]);

    const [childTurn] = (await snapshot(childId)).turns;
    assert.equal(childTurn.message, task);
    assert.equal(childTurn.status, 'running');
    const readOnly = /Чат субагента доступен для чтения/;
    const requestId = randomUUID();
    await assert.rejects(core.handle({ type: 'turn.send', conversationId: childId, requestId, message: 'extra' }), readOnly);
    await assert.rejects(core.handle({ type: 'turn.abort', conversationId: childId, turnId: childTurn.id }), readOnly);
    await assert.rejects(core.handle({ type: 'conversation.config', conversationId: childId, expectedVersion: 1, ...override }), readOnly);
    await assert.rejects(core.handle({ type: 'conversation.compact', conversationId: childId, requestId }), readOnly);
    const fork = await core.handle({ type: 'conversation.fork', conversationId: childId, requestId });
    assert.ok('status' in fork && fork.status === 'failed' && 'error' in fork);
    assert.match(fork.error!, readOnly);

    childPrompt.delta('PRIVATE_CHILD_RESULT');
    childPrompt.complete();
    const delivered = await request;
    assert.deepEqual(delivered, { kind: 'returned', isError: false, text: 'PRIVATE_CHILD_RESULT', truncated: false });
    assert.deepEqual(await exchangeSubagentTool(connection, 'subagent-call-one', { task }), delivered);
    assert.equal((await exchangeSubagentTool(connection, 'subagent-call-one', { task: 'Different task' })).kind, 'rejected');


    parentPrompt.complete();
    await app.settled(parent.id, 'succeeded');
    assert.equal((await exchangeSubagentTool(connection, 'subagent-call-one', { task })).kind, 'rejected');
    assert.deepEqual(app.opens, [plain.id, parent.id, childId]);
    assert.deepEqual(app.closed, [childId]);
    assert.deepEqual((await snapshot()).conversations.filter(chat => chat.managedSubagentId).map(chat => chat.id), [childId]);
    assert.deepEqual((await snapshot(parent.id)).turns.map(turn => [turn.message, turn.text]),
      [['PRIVATE_PARENT_MESSAGE', 'PRIVATE_PARENT_RESULT']]);
    assert.deepEqual((await snapshot(childId)).turns.map(turn => [turn.message, turn.text]), [[task, 'PRIVATE_CHILD_RESULT']]);
  } finally { await core.close(); }
});

test('one parent can dispatch three simultaneous tasks through its private lease', delegation, async t => {
  const directory=profile(t);
  const app=workspace(directory);
  try {
    const project=await app.core.handle({ type:'project.create', root:directory }) as Project;
    const chat=await createChat(app.core,project,process.platform === 'darwin' ? settings : undefined);
    const parent=await app.send(chat.id,'Delegate three equations');
    const tasks=['equation A','equation B','equation C'];
    const requests=tasks.map((task,i)=>exchangeSubagentTool(parent.options.subagent!, 'call-'+i,{task}));
    const children=await Promise.all(tasks.map(task=>until(()=>app.prompts.get(task),task)));
    assert.equal(new Set(children.map(c=>c.options.sessionDir)).size,3);
    children.forEach((child,i)=>{child.delta('result-'+i);child.complete()});
    const results=await Promise.all(requests);
    assert.deepEqual(results.map(r=>r.kind==='returned'&&r.text),['result-0','result-1','result-2']);
    parent.complete();
    await app.settled(chat.id,'succeeded');
    assert.equal((await app.snapshot(chat.id)).turns[0].feed?.filter(e=>e.kind==='child').length,3);
  } finally {await app.core.close()}
});

test('Aborting the parent cancels its actual delegated child and retires the child session', delegation, async t => {
  const directory = profile(t);
  const app = workspace(directory);
  const { core } = app;
  try {
    const project = await core.handle({ type: 'project.create', root: directory }) as Project;
    const parent = await createChat(core, project, settings);
    const parentPrompt = await app.send(parent.id, 'Cancelled parent');
    assert.ok(parentPrompt.options.subagent);
    const task = 'Cancelled child';
    const request = exchangeSubagentTool(parentPrompt.options.subagent, 'subagent-cancel', { task });
    const child = await until(() => app.prompts.get(task), 'child before cancelling');
    const childId = basename(child.options.sessionDir);
    await core.handle({ type: 'turn.abort', conversationId: parent.id, turnId: parentPrompt.turn.id });
    await app.settled(parent.id, 'cancelled');
    await app.settled(childId, 'cancelled');
    assert.deepEqual(await request, { kind: 'returned', isError: true, text: 'Подзадача субагента остановлена.', truncated: false });
    assert.deepEqual([...app.aborted].sort(), [parent.id, childId].sort());
    assert.deepEqual(app.closed, [childId]);
    assert.equal(child.options.signal.aborted, true);
  } finally { await core.close(); }
});

test('A workflow step keeps the pinned read tool while ordinary chat receives delegation', delegation, async t => {
  const directory = profile(t);
  const app = workspace(directory);
  const { core } = app;
  try {
    const project = await core.handle({ type: 'project.create', root: directory }) as Project;
    const tools = ['read', ...(process.platform === 'darwin' ? ['bash'] : []), SUBAGENT_CAPABILITY];
    const chat = await createChat(core, project, { ...settings, piTools: tools });
    assert.ok(chat.agentRevisionId);
    const ordinary = await app.send(chat.id, 'Ordinary chat with the same revision');
    assert.deepEqual(ordinary.options.agent?.piTools, tools);
    assert.ok(ordinary.options.subagent);
    ordinary.complete();
    await app.settled(chat.id, 'succeeded');

    const graph: WorkflowGraph = { name: 'Scoped tools', nodes: [
      { id: 'start', kind: 'start', label: 'Start', position: { x: 0, y: 0 }, detail: '' },
      { id: 'agent', kind: 'agent', label: 'Agent', position: { x: 1, y: 0 }, detail: 'Inspect the workflow input.',
        agentRevisionId: chat.agentRevisionId, resultFormat: 'text' },
      { id: 'end', kind: 'end', label: 'End', position: { x: 2, y: 0 }, detail: '' },
    ], edges: [
      { id: 'first', source: 'start', target: 'agent', branch: 'next' },
      { id: 'second', source: 'agent', target: 'end', branch: 'next' },
    ] };
    const draft = await core.handle({ type: 'workflow.save', id: randomUUID(), expectedVersion: 0, graph }) as WorkflowDefinition;
    const published = await core.handle({ type: 'workflow.publish', id: draft.id, expectedVersion: draft.draftVersion }) as WorkflowDefinition;
    const input = 'WORKFLOW_ONLY_INPUT';
    const run = await core.handle({ type: 'workflow.run.start', requestId: randomUUID(), projectId: project.id,
      revisionId: published.revisions[0].id, input });
    assert.ok('activations' in run);
    const prompt = await until(() => [...app.prompts].find(([message]) => message.includes(input))?.[1], 'workflow agent prompt');
    assert.deepEqual(prompt.options.agent?.piTools, ['read']);
    assert.equal(prompt.options.subagent, undefined);
    const stepChatId = basename(prompt.options.sessionDir);
    const stepChat = (await app.snapshot(stepChatId)).conversations.find(item => item.id === stepChatId);
    assert.equal(stepChat?.managedWorkflowRunId, run.id);
    assert.equal(stepChat?.agentRevisionId, chat.agentRevisionId);
    prompt.delta('Workflow agent finished.');
    prompt.complete();
    const completed = await until(async () => {
      const current = await core.handle({ type: 'workflow.run.get', runId: run.id });
      return 'activations' in current && current.status === 'succeeded' ? current : undefined;
    }, 'successful workflow');
    assert.deepEqual(completed.activations.map(item => item.kind), ['start', 'agent', 'end']);
    assert.deepEqual(app.opens, [chat.id, stepChatId]);
  } finally { await core.close(); }
});

test('Recovery cancels queued children and marks dispatched children interrupted without opening Pi', async t => {
  const directory = profile(t);
  const store = new Store(join(directory, 'state.sqlite'));
  const interrupted: string[] = [];
  let queued = '';
  try {
    const project = store.project(directory, 'Recovery');
    const draft = store.saveAgent(randomUUID(), 0, settings);
    const { id: revisionId } = store.publishAgent(draft.id, draft.draftVersion).revisions[0];
    for (const dispatched of [false, true]) {
      const parent = store.newConversation(project.id, revisionId);
      const { turn } = store.enqueue(parent.id, randomUUID(), 'Dispatched parent');
      store.state(turn.id, 'running');
      store.intent(turn.id);
      interrupted.push(turn.id);
      const started = store.startSubagent({ projectId: project.id, parentConversationId: parent.id, parentTurnId: turn.id,
        toolCallId: 'subagent-crash', task: 'Unfinished child' });
      assert.equal(started.kind, 'created');
      const { childTurnId } = started.run;
      if (dispatched) {
        store.state(childTurnId, 'running');
        store.intent(childTurnId);
        interrupted.push(childTurnId);
      } else queued = childTurnId;
    }
  } finally { store.close(); }

  const app = workspace(directory);
  try {
    await immediate();
    const { turns, conversations } = await app.snapshot();
    assert.deepEqual(app.opens, []);
    assert.equal(turns.length, 4);
    assert.deepEqual(turns.filter(turn => turn.status === 'interrupted').map(turn => turn.id), interrupted);
    const cancelled = turns.find(turn => turn.id === queued);
    assert.equal(cancelled?.status, 'cancelled');
    assert.match(cancelled?.error ?? '', /восстановлении родительского чата/);
    assert.equal(conversations.filter(chat => chat.managedSubagentId).length, 2);
  } finally { await app.core.close(); }
});
