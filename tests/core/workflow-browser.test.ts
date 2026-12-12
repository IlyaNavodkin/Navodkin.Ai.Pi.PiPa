import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { BROWSER_INPUT_CAPABILITY, BROWSER_NAVIGATION_CAPABILITY, BROWSER_TOOL_CAPABILITY,
  type AgentDefinition, type AgentSettings, type DesktopValue, type Project, type TurnEvent } from '../../packages/contracts';
import type { BrowserInputRequest, BrowserInputScope } from '../../packages/contracts/browser';
import type { WorkflowDefinition, WorkflowGraph } from '../../packages/contracts/workflow';
import type { WorkflowRun, WorkflowRunStatus } from '../../packages/contracts/workflow-run';
import type { BrowserBridge } from '../../packages/core/browser-bridge';
import { Core } from '../../packages/core/core';

const agent: AgentSettings = { name: 'Шаг с браузером', description: '', avatar: 'grid', avatarTone: 'iris',
  model: 'default', thinking: 'default', instructions: '', piTools: ['read'], mcpTools: [] };
const token = { endpoint: '\\\\.\\pipe\\workflow-browser-fixture', token: 'workflow-browser-fixture' };

function profile(t: TestContext): string {
  const tmp = realpathSync(tmpdir());
  const directory = mkdtempSync(join(tmp, 'pi-pa-workflow-browser-'));
  t.after(() => {
    const resolved = realpathSync(directory);
    assert.equal(dirname(resolved), tmp);
    assert.ok(basename(resolved).startsWith('pi-pa-workflow-browser-'));
    rmSync(resolved, { recursive: true, force: true, maxRetries: 3 });
  });
  return directory;
}

function bridge(leases: Array<Parameters<BrowserBridge['authorize']>[0]>): BrowserBridge {
  return {
    async authorize(scope) {
      leases.push(scope);
      return { env: { PIPA_BROWSER_ENDPOINT: token.endpoint, PIPA_BROWSER_TOKEN: token.token }, release() {} };
    },
    async close() {},
  };
}

async function publishAgent(core: Core, piTools: readonly string[]): Promise<string> {
  const draft = await core.handle({ type: 'agent.save', id: randomUUID(), expectedVersion: 0,
    settings: { ...agent, piTools } }) as AgentDefinition;
  const published = await core.handle({ type: 'agent.publish', id: draft.id, expectedVersion: draft.draftVersion }) as AgentDefinition;
  return published.revisions[0].id;
}

async function workflowDraft(core: Core, agentRevisionId: string, browser: boolean) {
  const graph: WorkflowGraph = { name: 'Проверка', nodes: [
    { id: 'start', kind: 'start', label: 'Начало', position: { x: 0, y: 0 }, detail: '' },
    { id: 'task', kind: 'agent', label: 'Шаг', position: { x: 1, y: 0 }, detail: browser ? 'Открой вкладку.' : 'Ответь текстом.',
      agentRevisionId, ...(browser ? { browser: true as const } : {}) },
    { id: 'end', kind: 'end', label: 'Конец', position: { x: 2, y: 0 }, detail: '' },
  ], edges: [
    { id: 'begin', source: 'start', target: 'task', branch: 'next' },
    { id: 'done', source: 'task', target: 'end', branch: 'next' },
  ] };
  return await core.handle({ type: 'workflow.save', id: randomUUID(), expectedVersion: 0, graph }) as WorkflowDefinition;
}

async function publishWorkflow(core: Core, projectId: string, agentRevisionId: string, browser: boolean) {
  const draft = await workflowDraft(core, agentRevisionId, browser);
  const published = await core.handle({ type: 'workflow.publish', id: draft.id, expectedVersion: draft.draftVersion }) as WorkflowDefinition;
  return { type: 'workflow.run.start', projectId, revisionId: published.revisions[0].id, requestId: randomUUID(), input: 'Проверь' } as const;
}

function workflowRun(value: DesktopValue): WorkflowRun {
  assert.ok('activations' in value);
  return value;
}

async function waitFor(core: Core, id: string, status: WorkflowRunStatus): Promise<WorkflowRun> {
  let latest: WorkflowRun | undefined;
  for (let attempt = 0; attempt < 160; attempt++) {
    latest = workflowRun(await core.handle({ type: 'workflow.run.get', runId: id }));
    if (latest.status === status) return latest;
    if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(latest.status)) break;
    await wait(10);
  }
  assert.fail(`Expected ${status}, found ${latest?.status}: ${latest?.error ?? ''}`);
}

test('a workflow browser step waits without taking the serial agent slot, and only its exact visible chat releases it', async t => {
  const directory = profile(t);
  const events: TurnEvent[] = [];
  const leases: Array<Parameters<BrowserBridge['authorize']>[0]> = [];
  const opens: { piTools?: readonly string[]; browser?: typeof token }[] = [];
  const core = new Core(directory, async ({ agent, browser }) => {
    opens.push({ piTools: agent?.piTools, browser });
    return { async prompt(_message, onText) { onText('Готово'); return { status: 'succeeded' }; }, async abort() {}, async close() {} };
  }, event => { if (event.type === 'turn') events.push(event); }, undefined, bridge(leases));
  try {
    const project = await core.handle({ type: 'project.create', root: directory }) as Project;
    const revision = await publishAgent(core, ['read', BROWSER_TOOL_CAPABILITY, BROWSER_INPUT_CAPABILITY]);
    const start = await publishWorkflow(core, project.id, revision, true);
    const { id } = workflowRun(await core.handle(start));
    const waiting = await waitFor(core, id, 'queued');
    const step = waiting.activations[1];
    assert.ok(step.conversationId && step.turnId);
    assert.equal(step.browser, true);
    assert.equal(step.waitingForBrowser, true);
    assert.deepEqual(opens, []);
    const creation = events.find(event => event.turn.id === step.turnId && event.turn.status === 'queued');
    assert.equal(creation?.conversation?.id, step.conversationId);
    assert.equal(creation?.conversation?.workflowBrowser, true);
    const before = await core.handle({ type: 'snapshot' });
    assert.ok('conversations' in before);
    assert.equal(before.conversations.find(chat => chat.id === step.conversationId)?.workflowBrowser, true);
    const published = await core.handle({ type: 'workflow.revision.get', revisionId: start.revisionId });
    assert.ok('graph' in published && published.graph.nodes.find(node => node.id === 'task')?.browser === true);

    core.setWorkflowBrowserScope({ projectId: randomUUID(), conversationId: step.conversationId });
    core.setWorkflowBrowserScope({ projectId: project.id, conversationId: randomUUID() });
    const plain = workflowRun(await core.handle(await publishWorkflow(core, project.id, revision, false)));
    const plainDone = await waitFor(core, plain.id, 'succeeded');
    assert.deepEqual(opens, [{ piTools: ['read'], browser: undefined }]);
    assert.deepEqual(await core.handle(start), waiting);

    core.setWorkflowBrowserScope({ projectId: project.id, conversationId: step.conversationId });
    const completed = await waitFor(core, id, 'succeeded');
    const opened = completed.activations[1];
    assert.equal(opened.turnId, step.turnId);
    assert.equal(opened.waitingForBrowser, undefined);
    assert.deepEqual(opens[1], { piTools: ['read', BROWSER_TOOL_CAPABILITY, BROWSER_INPUT_CAPABILITY], browser: token });
    assert.equal(leases.length, 1);
    assert.equal(leases[0].allowNavigation, true);
    assert.equal(leases[0].allowInput, true);
    const after = await core.handle({ type: 'snapshot' });
    assert.ok('conversations' in after);
    assert.equal(after.conversations.find(chat => chat.id === plainDone.activations[1].conversationId)?.workflowBrowser, undefined);
  } finally { await core.close(); }
});

test('a browser opt-in requires the pinned browser capability at publication', async t => {
  const directory = profile(t);
  const core = new Core(directory, async () => { assert.fail('Publishing must not open Pi'); }, () => {});
  try {
    const revision = await publishAgent(core, ['read', BROWSER_NAVIGATION_CAPABILITY]);
    const draft = await workflowDraft(core, revision, true);
    assert.equal(draft.draft.nodes.find(node => node.id === 'task')?.browser, true);
    await assert.rejects(core.handle({ type: 'workflow.publish', id: draft.id, expectedVersion: draft.draftVersion }), /браузер/i);
  } finally { await core.close(); }
});

test('a panel detached while Pi starts returns the same workflow turn to the queue before any prompt', { timeout: 8_000 }, async t => {
  const directory = profile(t);
  const firstProcess = Promise.withResolvers<void>();
  const finishStartup = Promise.withResolvers<void>();
  let opened = 0;
  let prompts = 0;
  const core = new Core(directory, async () => {
    if (++opened === 1) {
      firstProcess.resolve();
      await finishStartup.promise;
    }
    return {
      async prompt(_message, onText) { prompts++; onText('Готово'); return { status: 'succeeded' }; },
      async abort() {}, async close() {},
    };
  }, () => {}, undefined, bridge([]));
  try {
    const project = await core.handle({ type: 'project.create', root: directory }) as Project;
    const revision = await publishAgent(core, ['read', BROWSER_TOOL_CAPABILITY]);
    const start = await publishWorkflow(core, project.id, revision, true);
    const { id, activations } = workflowRun(await core.handle(start));
    const browserStep = activations[1];
    assert.ok(browserStep.conversationId && browserStep.turnId);
    const scope = { projectId: project.id, conversationId: browserStep.conversationId };
    core.setWorkflowBrowserScope(scope);
    await firstProcess.promise;
    core.setWorkflowBrowserScope(undefined);
    finishStartup.resolve();

    const waiting = await waitFor(core, id, 'queued');
    assert.equal(waiting.activations[1].waitingForBrowser, true);
    assert.equal(waiting.activations[1].turnId, browserStep.turnId);
    assert.equal(prompts, 0);
    core.setWorkflowBrowserScope(scope);
    const finished = await waitFor(core, id, 'succeeded');
    assert.equal(finished.activations[1].turnId, browserStep.turnId);
    assert.equal(finished.activations[1].attempts?.length, 1);
    assert.equal(opened, 2);
    assert.equal(prompts, 1);
  } finally { finishStartup.resolve(); await core.close(); }
});

for (const outcome of ['unknown', 'dispatched'] as const) {
  test(`a browser workflow interrupts on durable ${outcome} and does not replay after recovery`, async t => {
    const directory = profile(t);
    const leases: Array<Parameters<BrowserBridge['authorize']>[0]> = [];
    const entered = Promise.withResolvers<void>();
    const complete = Promise.withResolvers<void>();
    let opens = 0;
    const open: ConstructorParameters<typeof Core>[1] = async () => {
      opens++;
      return {
        async prompt(_message, onText) {
          entered.resolve();
          await complete.promise;
          onText('Модель заявила об успехе.');
          return { status: 'succeeded' };
        },
        async abort() { complete.resolve(); }, async close() { complete.resolve(); },
      };
    };
    let core = new Core(directory, open, () => {}, undefined, bridge(leases));
    try {
      const project = await core.handle({ type: 'project.create', root: directory }) as Project;
      const revision = await publishAgent(core, ['read', BROWSER_TOOL_CAPABILITY]);
      const start = await publishWorkflow(core, project.id, revision, true);
      const waiting = workflowRun(await core.handle(start));
      const step = waiting.activations[1];
      assert.ok(step.conversationId && step.turnId);
      const scope: BrowserInputScope = { projectId: project.id, conversationId: step.conversationId };
      assert.equal(opens, 0);
      await core.close();
      core = new Core(directory, open, () => {}, undefined, bridge(leases));
      assert.deepEqual(await core.handle(start), waiting);
      assert.equal(opens, 0);

      core.setWorkflowBrowserScope(scope);
      await entered.promise;
      assert.equal(leases[0].allowInput, false);
      assert.equal(leases[0].active?.(), step.turnId);
      const request: BrowserInputRequest = { type: 'input', ...scope, actionId: randomUUID(),
        target: { tabId: randomUUID(), documentId: randomUUID() }, operation: { kind: 'navigate', url: 'https://example.test/' } };
      core.setWorkflowBrowserScope(undefined);
      assert.equal(leases[0].active?.(), step.turnId);
      assert.throws(() => core.beginBrowserInput(step.turnId!, request));
      core.setWorkflowBrowserScope(scope);
      core.beginBrowserInput(step.turnId, request);
      assert.equal(core.authorizeBrowserInput(request, step.turnId), true);
      if (outcome === 'unknown') assert.equal(core.finishBrowserInput(request.actionId, 'unknown'), 'unknown');
      assert.throws(() => core.beginBrowserInput(step.turnId!, { ...request, actionId: randomUUID() }));
      assert.equal(leases[0].active?.(), step.turnId);
      complete.resolve();

      const interrupted = await waitFor(core, waiting.id, 'interrupted');
      assert.deepEqual(interrupted.activations.map(item => [item.nodeId, item.status]), [['start', 'succeeded'], ['task', 'interrupted']]);
      assert.match(interrupted.error ?? '', /браузер/i);
      await core.close();
      core = new Core(directory, open, () => {}, undefined, bridge(leases));
      assert.deepEqual(await core.handle(start), interrupted);
      assert.equal(opens, 1);
      const db = new DatabaseSync(join(directory, 'state.sqlite'), { readOnly: true });
      try { assert.equal(db.prepare('SELECT state FROM browser_actions WHERE id = ?').get(request.actionId)?.state, 'unknown'); }
      finally { db.close(); }
    } finally { complete.resolve(); await core.close(); }
  });
}
