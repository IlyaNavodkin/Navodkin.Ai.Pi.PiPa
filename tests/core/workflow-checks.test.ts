import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import type { DesktopValue } from '../../packages/contracts';
import type { WorkflowExecutableCheck, WorkflowGraph } from '../../packages/contracts/workflow';
import type { WorkflowRun, WorkflowRunRequest } from '../../packages/contracts/workflow-run';
import { Core } from '../../packages/core/core';
import { Store } from '../../packages/core/store';
import { WORKFLOW_CHECK_AUTHORITY_FILENAME } from '../../packages/core/workflow-checks';
import type { WorkflowCheckOutcome, WorkflowCheckRunner } from '../../packages/core/workflow-check-runner';

type Start = Extract<WorkflowRunRequest, { type: 'workflow.run.start' }>;
const spec: WorkflowExecutableCheck = { executable: 'C:\\fixture\\check.exe', args: ['', 'тест run'], timeoutMs: 1200 };
const sha256 = 'a'.repeat(64);
const branches = ['pass', 'fail', 'block'] as const;
const graph: WorkflowGraph = {
  name: 'Исполняемая проверка',
  nodes: [
    { id: 'start', kind: 'start', label: 'Начало', position: { x: 0, y: 0 }, detail: '' },
    { id: 'check', kind: 'check', label: 'Локальная проверка', position: { x: 1, y: 0 }, detail: '', executableCheck: spec },
    ...branches.map((branch, y) => ({
      id: branch, kind: 'end' as const, label: branch, position: { x: 2, y }, detail: '',
    })),
  ],
  edges: [
    { id: 'call', source: 'start', target: 'check', branch: 'next' },
    ...branches.map(branch => ({ id: branch, source: 'check', target: branch, branch })),
  ],
};

function fixture(t: TestContext, prefix = 'pi-pa-checks-'): string {
  const tmp = realpathSync(tmpdir());
  const profile = mkdtempSync(join(tmp, prefix));
  t.after(() => {
    const resolved = realpathSync(profile);
    assert.equal(dirname(resolved), tmp);
    assert.ok(basename(resolved).startsWith(prefix));
    rmSync(resolved, { recursive: true, force: true, maxRetries: 3 });
  });
  return profile;
}

function seed(profile: string, agentBeforeCheck = false): Start {
  const store = new Store(join(profile, 'state.sqlite'));
  try {
    const project = store.project(profile, 'Проект');
    const workflowId = randomUUID();
    let revisionGraph = graph;
    if (agentBeforeCheck) {
      const agentId = randomUUID();
      store.saveAgent(agentId, 0, {
        name: 'Проверяющий', description: '', avatar: 'grid', avatarTone: 'iris', model: 'default', thinking: 'default',
        instructions: '', piTools: ['read'], mcpTools: [],
      });
      const agent = store.publishAgent(agentId, 1).revisions[0];
      revisionGraph = { ...graph, nodes: [...graph.nodes, {
        id: 'agent', kind: 'agent', label: 'Агент', detail: 'Проверь проект.', position: { x: 0, y: 1 }, agentRevisionId: agent.id,
      }], edges: [
        { id: 'before', source: 'start', target: 'agent', branch: 'next' },
        { id: 'after', source: 'agent', target: 'check', branch: 'next' }, ...graph.edges.slice(1),
      ] };
    }
    store.saveWorkflow(workflowId, 0, revisionGraph);
    const revision = store.publishWorkflow(workflowId, 1).revisions[0];
    return { type: 'workflow.run.start', requestId: randomUUID(), projectId: project.id, revisionId: revision.id, input: '' };
  } finally { store.close(); }
}

function startWithTrust(store: Store, profile: string, start: Start & { checkApprovalId: string }): string {
  return store.workflowRuns.start(start, {
    id: start.checkApprovalId, projectId: start.projectId, revisionId: start.revisionId, expiresAt: Date.now() + 10_000,
    checks: [{ ...spec, nodeId: 'check', label: 'Локальная проверка', cwd: profile, sha256 }],
  });
}

const prepare: WorkflowCheckRunner['prepare'] = async (cwd, check) => ({ ...check, cwd, sha256 });

function open(profile: string, run: WorkflowCheckRunner['run']): Core {
  return new Core(profile, async () => ({
    prompt: async (_message, emit) => { emit('Pi продолжает отвечать.'); return { status: 'succeeded' }; },
    abort: async () => {},
    close: async () => {},
  }), () => {}, undefined, undefined, undefined, undefined, { prepare, run });
}

function asRun(value: DesktopValue): WorkflowRun {
  assert.ok('activations' in value);
  return value;
}

async function preview(core: Core, { projectId, revisionId }: Start) {
  const value = await core.handle({ type: 'workflow.run.prepareChecks', projectId, revisionId });
  assert.ok('kind' in value && value.kind === 'workflow_check_preview');
  assert.ok(value.checkApprovalId && value.expiresAt);
  return value;
}

function read(core: Core, runId: string): Promise<WorkflowRun> {
  return core.handle({ type: 'workflow.run.get', runId }).then(asRun);
}

async function when<T>(readValue: () => T | Promise<T>, matches: (value: T) => boolean, message: string): Promise<T> {
  for (let attempt = 0; attempt < 150; attempt++) {
    const value = await readValue();
    if (matches(value)) return value;
    await setTimeout(10);
  }
  assert.fail(message);
}

test('executable checks require single-use scoped trust and persist exact dispatch before branch and output', async t => {
  const profile = fixture(t);
  const request = seed(profile);
  const stdout = 'Ж'.repeat(2000);
  const outcomes: WorkflowCheckOutcome[] = [
    { kind: 'exited', exitCode: 0, stdout, stderr: 'диагностика' },
    { kind: 'exited', exitCode: 9, stderr: 'ограничено', stderrTruncated: true },
    { kind: 'blocked', reason: 'identity_changed' },
  ];
  let launches = 0;
  const core = open(profile, async identity => {
    assert.deepEqual(identity, { ...spec, cwd: profile, sha256 });
    const db = new DatabaseSync(join(profile, 'state.sqlite'), { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT count(*) AS total FROM workflow_check_executions WHERE status = 'dispatched'").get()?.total, 1);
    } finally { db.close(); }
    return outcomes[launches++];
  });
  let firstStart: Start | undefined;
  let firstRun: WorkflowRun | undefined;
  try {
    await assert.rejects(core.handle(request), /подтверд/iu);
    assert.equal(launches, 0);
    for (const [index, branch] of branches.entries()) {
      const approval = await preview(core, request);
      assert.deepEqual(approval.checks, [{ ...spec, nodeId: 'check', label: 'Локальная проверка', sha256 }]);
      assert.equal(approval.cwd, profile);
      if (!index) {
        await assert.rejects(core.handle({ ...request, projectId: randomUUID(), checkApprovalId: approval.checkApprovalId }));
      }
      const start = { ...request, requestId: randomUUID(), checkApprovalId: approval.checkApprovalId };
      const queued = asRun(await core.handle(start));
      const completed = await when(() => read(core, queued.id), value => value.status === 'succeeded', branch);
      const check = completed.activations.find(item => item.nodeId === 'check');
      assert.ok(check?.checkExecution);
      assert.equal(check.branch, branch);
      assert.equal(check.checkExecution.status, branch);
      assert.equal(completed.activations.at(-1)?.nodeId, branch);
      assert.equal(asRun(await core.handle(start)).id, completed.id);
      await assert.rejects(core.handle({ ...start, requestId: randomUUID() }), /подтверд/iu);
      if (!index) {
        firstStart = start;
        firstRun = completed;
        assert.equal(Buffer.byteLength(check.checkExecution.stdout ?? ''), 2048);
        assert.equal(check.checkExecution.stdoutTruncated, true);
        assert.equal(check.checkExecution.stderrTruncated, undefined);
        const output = await core.handle({ type: 'workflow.check.output', runId: completed.id, activationId: check.id });
        assert.ok('kind' in output && output.kind === 'workflow_check_output');
        assert.deepEqual(output.checkExecution, { status: 'pass', exitCode: 0, stdout, stderr: 'диагностика' });
        await assert.rejects(core.handle({ type: 'workflow.check.output', runId: randomUUID(), activationId: check.id }), /не найден/iu);
      }
      if (branch === 'fail') assert.equal(check.checkExecution.stderrTruncated, true);
      if (branch === 'block') assert.equal(check.checkExecution.reason, 'identity_changed');
    }
    assert.equal(launches, 3);
  } finally { await core.close(); }
  const reopened = open(profile, async () => assert.fail('A recorded run must not relaunch its executable'));
  try {
    assert.ok(firstStart && firstRun);
    assert.equal(asRun(await reopened.handle(firstStart)).id, firstRun.id);
    assert.deepEqual(await read(reopened, firstRun.id), firstRun);
  } finally { await reopened.close(); }
});

test('two executable slots leave normal chat responsive and dispatch waiting checks once in queue order', async t => {
  const profile = fixture(t);
  const request = seed(profile);
  const pending: Array<ReturnType<typeof Promise.withResolvers<WorkflowCheckOutcome>>> = [];
  const core = open(profile, async (_identity, signal) => {
    const release = Promise.withResolvers<WorkflowCheckOutcome>();
    pending.push(release);
    signal?.addEventListener('abort', () => release.resolve({ kind: 'unknown', reason: 'cancelled' }), { once: true });
    return release.promise;
  });
  try {
    const runs: WorkflowRun[] = [];
    for (let index = 0; index < 3; index++) {
      const { checkApprovalId } = await preview(core, request);
      runs.push(asRun(await core.handle({ ...request, requestId: randomUUID(), checkApprovalId })));
    }
    assert.equal(pending.length, 2);
    assert.equal((await read(core, runs[2].id)).status, 'queued');
    const conversation = await core.handle({ type: 'conversation.create', projectId: request.projectId });
    assert.ok('id' in conversation);
    await core.handle({ type: 'turn.send', conversationId: conversation.id, requestId: randomUUID(), message: 'Статус' });
    const history = await when(() => core.handle({ type: 'snapshot', conversationId: conversation.id }),
      value => 'turns' in value && value.turns.some(turn => turn.status === 'succeeded'), 'Normal chat did not settle with both check slots busy');
    assert.ok('turns' in history);
    assert.equal(history.turns.at(-1)?.text, 'Pi продолжает отвечать.');
    assert.equal(pending.length, 2);
    pending[0].resolve({ kind: 'exited', exitCode: 0 });
    await when(() => pending.length, count => count === 3, 'A freed slot did not dispatch the third run');
    assert.equal((await read(core, runs[2].id)).status, 'running');
    const target = await read(core, runs[1].id);
    await core.handle({ type: 'workflow.run.control', runId: target.id, requestId: randomUUID(), expectedVersion: target.controlVersion, action: 'cancel' });
    const interrupted = await when(() => read(core, target.id), value => value.status === 'interrupted', 'Dispatched cancellation became falsely certain');
    assert.equal(interrupted.activations.at(-1)?.checkExecution?.status, 'unknown');
    assert.equal(interrupted.activations.at(-1)?.branch, undefined);
    pending[2].resolve({ kind: 'exited', exitCode: 0 });
    await when(() => read(core, runs[2].id), value => value.status === 'succeeded', 'Waiting check did not settle');
    assert.equal(pending.length, 3);
  } finally { await core.close(); }
});

test('startup turns an unexplained dispatched executable into terminal unknown and preserves the exact start receipt', async t => {
  const profile = fixture(t);
  const request = seed(profile);
  const checkApprovalId = randomUUID();
  const start = { ...request, checkApprovalId };
  const store = new Store(join(profile, 'state.sqlite'));
  let runId: string;
  try {
    runId = startWithTrust(store, profile, start);
    const staged = store.workflowRuns.advance(runId, () => false, { available: true, active: () => false })?.check;
    assert.ok(staged);
    assert.equal(store.workflowRuns.dispatchCheck(staged), true);
  } finally { store.close(); }
  let launches = 0;
  const core = open(profile, async () => { launches++; return { kind: 'exited', exitCode: 0 }; });
  try {
    const recovered = asRun(await core.handle(start));
    assert.equal(recovered.id, runId);
    assert.equal(recovered.status, 'interrupted');
    assert.deepEqual(recovered.activations.at(-1)?.checkExecution, { status: 'unknown', reason: 'recovered-unknown' });
    assert.equal(recovered.activations.at(-1)?.branch, undefined);
    assert.equal(launches, 0);
  } finally { await core.close(); }
});

test('a paused check stays authorized after normal restart and is blocked on resuming a profile copy', async t => {
  const profile = fixture(t);
  const directory = fixture(t, 'pi-pa-backup-stage-');
  const start = { ...seed(profile), checkApprovalId: randomUUID() };
  const store = new Store(join(profile, 'state.sqlite'));
  let runId: string;
  try {
    runId = startWithTrust(store, profile, start);
    store.workflowRuns.control({
      type: 'workflow.run.control', runId, requestId: randomUUID(), action: 'pause', expectedVersion: store.workflowRuns.get(runId).controlVersion,
    });
  } finally { store.close(); }
  assert.ok(readdirSync(profile).includes(WORKFLOW_CHECK_AUTHORITY_FILENAME));
  let launches = 0;
  const run: WorkflowCheckRunner['run'] = async () => { launches++; return { kind: 'exited', exitCode: 0 }; };
  const core = open(profile, run);
  try {
    const paused = await read(core, runId);
    assert.equal(paused.status, 'paused');
    const result = await core.handle({ type: 'profile.backup.snapshot', directory });
    assert.equal(result.kind, 'profile_snapshot');
    assert.ok(!readdirSync(directory).includes(WORKFLOW_CHECK_AUTHORITY_FILENAME));
    await core.handle({
      type: 'workflow.run.control', runId, requestId: randomUUID(), expectedVersion: paused.controlVersion, action: 'resume',
    });
    const completed = await when(() => read(core, runId), value => value.status === 'succeeded', 'Normal restart lost approval');
    assert.equal(completed.activations[1].checkExecution?.status, 'pass');
    assert.equal(launches, 1);
  } finally { await core.close(); }
  const copied = open(directory, run);
  try {
    const paused = await read(copied, runId);
    assert.equal(paused.status, 'paused');
    await copied.handle({
      type: 'workflow.run.control', runId, requestId: randomUUID(), expectedVersion: paused.controlVersion, action: 'resume',
    });
    const completed = await when(() => read(copied, runId), value => value.status === 'succeeded', 'Restored workflow did not follow block');
    assert.deepEqual(completed.activations[1].checkExecution, { status: 'block', reason: 'approval-invalid' });
    assert.equal(completed.activations.at(-1)?.nodeId, 'block');
    assert.equal(launches, 1);
  } finally { await copied.close(); }
});

test('retrying a known failed agent in a profile copy cannot activate imported executable trust', async t => {
  const profile = fixture(t);
  const directory = fixture(t, 'pi-pa-backup-stage-');
  const start = { ...seed(profile, true), checkApprovalId: randomUUID() };
  const store = new Store(join(profile, 'state.sqlite'));
  let runId: string;
  try {
    runId = startWithTrust(store, profile, start);
    const work = store.workflowRuns.advance(runId, () => false)?.event;
    assert.ok(work);
    store.state(work.turn.id, 'failed');
    store.workflowRuns.advance(runId, () => false);
    assert.equal(store.workflowRuns.get(runId).status, 'failed');
  } finally { store.close(); }
  let launches = 0;
  const run: WorkflowCheckRunner['run'] = async () => { launches++; return { kind: 'exited', exitCode: 0 }; };
  const original = open(profile, run);
  try { await original.handle({ type: 'profile.backup.snapshot', directory }); }
  finally { await original.close(); }
  const copied = open(directory, run);
  try {
    const failed = await read(copied, runId);
    const agent = failed.activations.find(item => item.canRetry);
    assert.ok(agent);
    await copied.handle({ type: 'workflow.activation.retry', runId, activationId: agent.id, expectedAttempt: 1, requestId: randomUUID() });
    const completed = await when(() => read(copied, runId), value => value.status === 'succeeded', 'Imported retry did not settle');
    assert.equal(completed.activations.find(item => item.id === agent.id)?.attempts?.length, 2);
    assert.deepEqual(completed.activations.find(item => item.kind === 'check')?.checkExecution, { status: 'block', reason: 'approval-invalid' });
    assert.equal(launches, 0);
  } finally { await copied.close(); }
});

test('dispatch revalidates the signed identity even after an activation reserved its runner slot', t => {
  const profile = fixture(t);
  const start = { ...seed(profile), checkApprovalId: randomUUID() };
  const store = new Store(join(profile, 'state.sqlite'));
  try {
    const runId = startWithTrust(store, profile, start);
    const capacity = { available: true, active: () => false };
    const reserved = store.workflowRuns.advance(runId, () => false, capacity)?.check;
    assert.ok(reserved);
    const other = new DatabaseSync(join(profile, 'state.sqlite'));
    try { other.prepare('UPDATE workflow_check_authorizations SET args = ? WHERE run_id = ?').run('["changed"]', runId); }
    finally { other.close(); }
    assert.equal(store.workflowRuns.dispatchCheck(reserved), false);
    assert.equal(store.workflowRuns.advance(runId, () => false, capacity)?.reschedule, true);
    const blocked = store.workflowRuns.get(runId).activations.find(item => item.kind === 'check');
    assert.deepEqual(blocked?.checkExecution, { status: 'block', reason: 'approval-invalid' });
  } finally { store.close(); }
});
