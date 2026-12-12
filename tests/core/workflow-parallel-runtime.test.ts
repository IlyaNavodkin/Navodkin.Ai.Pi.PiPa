import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate as immediate, setTimeout as wait } from 'node:timers/promises';
import type { DesktopValue, Project, Turn } from '../../packages/contracts';
import type { WorkflowGraph, WorkflowNode } from '../../packages/contracts/workflow';
import type { WorkflowRun, WorkflowRunControlAction, WorkflowRunRequest } from '../../packages/contracts/workflow-run';
import { Core } from '../../packages/core/core';
import worktreeGit = require('../../packages/core/project-worktree-git');
import { Store } from '../../packages/core/store';
import type { PiTurnResult } from '../../packages/pi-adapter/src';

const baseOid = '06abc3df'.repeat(5);
type Start = Extract<WorkflowRunRequest, { type: 'workflow.run.start' }>;

function node(id: string, kind: WorkflowNode['kind']): WorkflowNode {
  return { id, kind, label: id, detail: id, position: { x: 0, y: 0 } };
}

function fixture(t: TestContext) {
  const tmp = realpathSync.native(tmpdir());
  const prefix = 'pi-pa-parallel-runtime-';
  const directory = mkdtempSync(join(tmp, prefix));
  t.after(() => {
    const target = realpathSync.native(directory);
    assert.equal(dirname(target), tmp);
    assert.ok(basename(target).startsWith(prefix));
    rmSync(target, { recursive: true, force: true, maxRetries: 3 });
  });

  const profile = join(directory, 'profile');
  const sourceRoot = join(directory, 'source');
  mkdirSync(profile);
  mkdirSync(sourceRoot);
  const statePath = join(profile, 'state.sqlite');
  const store = new Store(statePath);
  try {
    const source = store.project(sourceRoot, 'Source repo');
    const draft = store.saveAgent(randomUUID(), 0, { name: 'Parallel test', description: '', model: 'default', thinking: 'default',
      avatar: 'grid', avatarTone: 'iris', instructions: 'PINNED_RUNTIME_INSTRUCTIONS', piTools: ['read'], mcpTools: [] });
    const agentRevisionId = store.publishAgent(draft.id, draft.draftVersion).revisions[0].id;
    function checkout(label: string): Project {
      const reserved = store.projectWorktrees.reserve({ type: 'project.worktree.create', projectId: source.id,
        requestId: randomUUID(), previewId: randomUUID(), baseOid });
      assert.equal(reserved.kind, 'reserved');
      const checkoutPath = join(profile, 'worktrees', reserved.worktree.worktreeId);
      mkdirSync(checkoutPath, { recursive: true });
      const ready = store.projectWorktrees.finish(reserved.worktree.worktreeId, 'ready', () => store.project(checkoutPath, label));
      assert.equal(ready.status, 'ready');
      return store.getProject(ready.projectId);
    }
    const left = checkout('Lane one checkout');
    const right = checkout('Lane two checkout');
    const agent = (id: string): WorkflowNode => ({ ...node(id, 'agent'), agentRevisionId, resultFormat: 'text' });
    const pairGraph: WorkflowGraph = { name: 'Pair', nodes: [node('start', 'start'), node('fanout', 'fanout'), agent('left'),
      agent('right'), node('join', 'join'), node('end', 'end')], edges: [
      { id: 'a', source: 'start', target: 'fanout', branch: 'next' },
      { id: 'b', source: 'fanout', target: 'left', branch: 'lane_1' },
      { id: 'c', source: 'fanout', target: 'right', branch: 'lane_2' },
      { id: 'd', source: 'left', target: 'join', branch: 'next' },
      { id: 'e', source: 'right', target: 'join', branch: 'next' },
      { id: 'f', source: 'join', target: 'end', branch: 'next' },
    ] };
    const serialGraph: WorkflowGraph = { name: 'Serial', nodes: [node('start', 'start'), agent('ordinary'), node('end', 'end')], edges: [
      { id: 'a', source: 'start', target: 'ordinary', branch: 'next' }, { id: 'b', source: 'ordinary', target: 'end', branch: 'next' },
    ] };
    function publish(graph: WorkflowGraph): Start {
      const draft = store.saveWorkflow(randomUUID(), 0, graph);
      const revision = store.publishWorkflow(draft.id, draft.draftVersion).revisions[0];
      return { type: 'workflow.run.start', requestId: randomUUID(), projectId: source.id, revisionId: revision.id, input: 'SHARED_RUNTIME_INPUT' };
    }
    const pair: Start = { ...publish(pairGraph), worktreeProjectIds: [left.id, right.id] };
    const serial = publish(serialGraph);
    return { profile, statePath, source, left, right, pair, serial };
  } finally { store.close(); }
}

function run(value: DesktopValue): WorkflowRun {
  assert.ok('activations' in value);
  return value;
}

async function until<Value>(find: () => Value | undefined | Promise<Value | undefined>, label: string): Promise<Value> {
  for (let attempt = 0; attempt < 400; attempt++) {
    const value = await find();
    if (value !== undefined) return value;
    await wait(10);
  }
  assert.fail('Timed out waiting for ' + label);
}

function runtime(t: TestContext, layout: ReturnType<typeof fixture>) {
  const checkedRoots: string[] = [];
  t.mock.method(worktreeGit, 'previewProjectWorktreeHead', async (root: string) => {
    checkedRoots.push(root);
    assert.ok(root === layout.left.root || root === layout.right.root, 'only a selected lane may be revalidated');
    return baseOid;
  });
  const opens: string[] = [];
  const aborted: string[] = [];
  const prompts: Array<{ cwd: string; conversationId: string; message: string;
    finish(status: PiTurnResult['status'], text: string, error?: string): void }> = [];
  const core = new Core(layout.profile, async ({ cwd, sessionDir, agent }) => {
    opens.push(cwd);
    assert.equal(agent?.instructions, 'PINNED_RUNTIME_INSTRUCTIONS');
    const result = Promise.withResolvers<PiTurnResult>();
    return {
      prompt(message, onText) {
        prompts.push({ cwd, conversationId: basename(sessionDir), message, finish(status, text, error) {
          if (text) onText(text);
          result.resolve({ status, error });
        } });
        return result.promise;
      },
      async abort() {
        aborted.push(cwd);
        result.resolve({ status: 'cancelled' });
      },
      async close() { result.resolve({ status: 'cancelled' }); },
    };
  }, () => {});
  const get = async (id: string) => run(await core.handle({ type: 'workflow.run.get', runId: id }));
  const status = (id: string, wanted: WorkflowRun['status']) => until(async () => {
    const current = await get(id);
    if (current.status === wanted) return current;
  }, `run ${id} is ${wanted}`);
  const prompt = (cwd: string, index = 0) => until(() => prompts.filter(item => item.cwd === cwd)[index], `Pi prompt at ${cwd}`);
  const control = async (current: WorkflowRun, action: WorkflowRunControlAction) => run(await core.handle({
    type: 'workflow.run.control', runId: current.id, expectedVersion: current.controlVersion, requestId: randomUUID(), action,
  }));
  const start = async (request: Start) => run(await core.handle(request));
  return { core, get, status, prompt, control, start, opens, aborted, checkedRoots };
}

function lanes(workflow: WorkflowRun) {
  assert.ok(workflow.parallel);
  return workflow.parallel.lanes.map(lane => {
    const step = workflow.activations.find(activation => activation.id === lane.activationId);
    assert.ok(step);
    return step;
  });
}

function joinResult(workflow: WorkflowRun) {
  const joined = workflow.activations.find(activation => activation.kind === 'join');
  assert.ok(joined?.result?.format === 'json');
  return joined.result.value as { lanes: Array<{ turnId: string }> };
}

test('Core opens both lanes in separate worktrees, pauses before join and preserves declared result order', async t => {
  const layout = fixture(t);
  const app = runtime(t, layout);
  try {
    const serial = await app.start(layout.serial);
    const ordinary = await app.prompt(layout.source.root);
    const secondSerial = await app.start({ ...layout.serial, requestId: randomUUID() });
    assert.equal(secondSerial.status, 'queued');
    assert.deepEqual(app.opens, [layout.source.root]);
    ordinary.finish('succeeded', 'First serial answer');
    await app.status(serial.id, 'succeeded');
    const secondOrdinary = await app.prompt(layout.source.root, 1);
    const pair = await app.start(layout.pair);
    assert.deepEqual(app.opens, [layout.source.root, layout.source.root]);
    assert.equal((await app.get(pair.id)).parallel?.status, 'pending');
    secondOrdinary.finish('succeeded', 'Second serial answer');
    await app.status(secondSerial.id, 'succeeded');

    const [left, right] = await Promise.all([app.prompt(layout.left.root), app.prompt(layout.right.root)]);
    assert.notEqual(left.conversationId, right.conversationId);
    assert.match(left.message, /left/);
    assert.match(right.message, /right/);
    assert.match(left.message, /SHARED_RUNTIME_INPUT/);
    assert.match(right.message, /SHARED_RUNTIME_INPUT/);
    assert.deepEqual([...new Set(app.checkedRoots)].sort(), [layout.left.root, layout.right.root].sort());
    assert.equal((await app.start(layout.pair)).id, pair.id);
    await assert.rejects(app.start({ ...layout.pair, worktreeProjectIds: [layout.right.id, layout.left.id] }), /requestId/i);
    const waiting = await app.start({ ...layout.serial, requestId: randomUUID() });
    assert.equal(waiting.status, 'queued');
    assert.equal(app.opens.length, 4);

    right.finish('succeeded', 'Second answer arrives first');
    const afterRight = await until(async () => {
      const current = await app.get(pair.id);
      if (lanes(current)[1].status === 'succeeded') return current;
    }, 'second lane committed');
    assert.equal(lanes(afterRight)[0].status, 'running');
    assert.equal(afterRight.activations.some(step => step.kind === 'join'), false);
    assert.equal((await app.get(waiting.id)).status, 'queued');

    const pausing = await app.control(afterRight, 'pause');
    assert.equal(pausing.status, 'pausing');
    left.finish('succeeded', 'First answer arrives second');
    const paused = await app.status(pair.id, 'paused');
    assert.equal(paused.activations.some(step => step.kind === 'join'), false);
    assert.deepEqual(lanes(paused).map(step => step.conversationId), [left.conversationId, right.conversationId]);
    await app.control(paused, 'resume');
    const joined = await app.status(pair.id, 'succeeded');
    assert.equal(joined.parallel?.status, 'succeeded');
    assert.deepEqual(lanes(joined).map(step => step.text), ['First answer arrives second', 'Second answer arrives first']);
    assert.deepEqual(joinResult(joined).lanes.map(lane => lane.turnId), lanes(joined).map(step => step.turnId));
    assert.deepEqual(joined.activations.map(step => step.kind), ['start', 'fanout', 'agent', 'agent', 'join', 'end']);
    const next = await app.prompt(layout.source.root, 2);
    next.finish('succeeded', 'Another sequential answer');
    await app.status(waiting.id, 'succeeded');
    assert.equal(app.opens.length, 5);
  } finally { await app.core.close(); }
});

test('A confirmed lane failure waits for the live peer and keeps its output without join', async t => {
  const layout = fixture(t);
  const app = runtime(t, layout);
  try {
    const pair = await app.start(layout.pair);
    const [left, right] = await Promise.all([app.prompt(layout.left.root), app.prompt(layout.right.root)]);
    left.finish('failed', 'Partial first-lane output', 'Confirmed first-lane failure');
    const live = await until(async () => {
      const current = await app.get(pair.id);
      if (lanes(current)[0].status === 'failed') return current;
    }, 'first lane failure committed');
    assert.equal(live.status, 'running');
    assert.equal(lanes(live)[1].status, 'running');
    assert.deepEqual(app.aborted, []);
    right.finish('succeeded', 'Confirmed second-lane output');
    const failed = await app.status(pair.id, 'failed');
    assert.equal(failed.parallel?.status, 'failed');
    assert.deepEqual(lanes(failed).map(step => step.status), ['failed', 'succeeded']);
    assert.equal(lanes(failed)[1].text, 'Confirmed second-lane output');
    assert.equal(failed.activations.some(step => step.kind === 'join'), false);
    assert.equal(app.opens.length, 2);
  } finally { await app.core.close(); }
});

test('Cancelling a live fanout reaches both Pi sessions and prevents join', async t => {
  const layout = fixture(t);
  const app = runtime(t, layout);
  try {
    const pair = await app.start(layout.pair);
    await Promise.all([app.prompt(layout.left.root), app.prompt(layout.right.root)]);
    await app.control(await app.get(pair.id), 'cancel');
    const cancelled = await app.status(pair.id, 'cancelled');
    assert.equal(cancelled.parallel?.status, 'cancelled');
    assert.deepEqual(app.aborted.slice().sort(), [layout.left.root, layout.right.root].sort());
    assert.deepEqual(lanes(cancelled).map(step => step.status), ['cancelled', 'cancelled']);
    assert.equal(cancelled.activations.some(step => step.kind === 'join'), false);
    assert.equal(app.opens.length, 2);
  } finally { await app.core.close(); }
});

test('Restart preserves known branch failure, gives interrupted peer priority and dispatches no replay', async t => {
  const layout = fixture(t);
  const store = new Store(layout.statePath);
  let runId: string;
  let failedTurn: Turn;
  let dispatchedTurn: Turn;
  try {
    runId = store.workflowRuns.start(layout.pair);
    const step = store.workflowRuns.advance(runId, () => false);
    assert.ok(step?.parallel);
    [failedTurn, dispatchedTurn] = step.parallel.events.map(event => event.turn);
    assert.ok(failedTurn && dispatchedTurn);
    store.state(failedTurn.id, 'running');
    store.intent(failedTurn.id);
    store.append(failedTurn.id, 'Persisted first-lane partial output');
    store.state(failedTurn.id, 'failed', 'Persisted first-lane error');
    store.state(dispatchedTurn.id, 'running');
    store.intent(dispatchedTurn.id);
  } finally { store.close(); }

  const app = runtime(t, layout);
  try {
    const interrupted = await app.status(runId, 'interrupted');
    assert.equal(interrupted.parallel?.status, 'interrupted');
    assert.deepEqual(lanes(interrupted).map(step => [step.turnId, step.status]),
      [[failedTurn.id, 'failed'], [dispatchedTurn.id, 'interrupted']]);
    assert.equal(interrupted.activations.some(step => step.kind === 'join'), false);
    const snapshot = await app.core.handle({ type: 'snapshot', conversationId: failedTurn.conversationId });
    assert.ok('turns' in snapshot);
    assert.equal(snapshot.turns[0].text, 'Persisted first-lane partial output');
    assert.equal(snapshot.turns[0].error, 'Persisted first-lane error');
    assert.equal((await app.start(layout.pair)).id, runId);
    await immediate();
    assert.deepEqual(app.checkedRoots, []);
    assert.deepEqual(app.opens, []);
  } finally { await app.core.close(); }
});
