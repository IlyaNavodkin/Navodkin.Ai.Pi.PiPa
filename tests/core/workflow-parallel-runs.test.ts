import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { WorkflowGraph } from '../../packages/contracts/workflow';
import type { WorkflowRunRequest } from '../../packages/contracts/workflow-run';
import { migrateArtifacts } from '../../packages/core/artifacts';
import { migrateProjectWorktrees } from '../../packages/core/project-worktrees';
import { Store } from '../../packages/core/store';
import { migrateWorkflowChecks } from '../../packages/core/workflow-checks';
import { migrateWorkflowResultResolutions } from '../../packages/core/workflow-result-resolutions';
import { migrateWorkflowControl, migrateWorkflowParallel, migrateWorkflowPredicates, migrateWorkflowRework, migrateWorkflowRuns } from '../../packages/core/workflow-runs';

type Start = Extract<WorkflowRunRequest, { type: 'workflow.run.start' }>;
const baseOid = 'a'.repeat(40);

function fixture(t: TestContext) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const project = store.project('original', 'Original');
  const agentId = randomUUID();
  store.saveAgent(agentId, 0, {
    name: 'Parallel test', description: '', model: 'default', thinking: 'default',
    avatar: 'grid', avatarTone: 'iris', instructions: '', piTools: ['read'], mcpTools: [],
  });
  const agentRevisionId = store.publishAgent(agentId, 1).revisions[0].id;
  const node = (id: string, kind: WorkflowGraph['nodes'][number]['kind']) =>
    ({ id, kind, label: id, detail: '', position: { x: 0, y: 0 } });
  function revision(parallel: boolean) {
    const graph: WorkflowGraph = {
      name: parallel ? 'Pair' : 'Serial',
      nodes: parallel ? [node('start', 'start'), node('fanout', 'fanout'),
        { ...node('first', 'agent'), agentRevisionId }, { ...node('second', 'agent'), agentRevisionId },
        node('join', 'join'), node('end', 'end')]
        : [node('start', 'start'), { ...node('first', 'agent'), agentRevisionId }, node('end', 'end')],
      edges: parallel ? [
        { id: 'a', source: 'start', target: 'fanout', branch: 'next' },
        { id: 'b', source: 'fanout', target: 'first', branch: 'lane_1' },
        { id: 'c', source: 'fanout', target: 'second', branch: 'lane_2' },
        { id: 'd', source: 'first', target: 'join', branch: 'next' },
        { id: 'e', source: 'second', target: 'join', branch: 'next' },
        { id: 'f', source: 'join', target: 'end', branch: 'next' },
      ] : [
        { id: 'a', source: 'start', target: 'first', branch: 'next' },
        { id: 'b', source: 'first', target: 'end', branch: 'next' },
      ],
    };
    const id = randomUUID();
    store.saveWorkflow(id, 0, graph);
    return store.publishWorkflow(id, 1).revisions[0].id;
  }
  function worktree(root: string, oid = baseOid, sourceProjectId = project.id): string {
    const reservation = store.projectWorktrees.reserve({ type: 'project.worktree.create',
      projectId: sourceProjectId, requestId: randomUUID(), previewId: randomUUID(), baseOid: oid });
    assert.equal(reservation.kind, 'reserved');
    const worktree = store.projectWorktrees.finish(reservation.worktree.worktreeId, 'ready', () => store.project(root, root));
    assert.equal(worktree.status, 'ready');
    return worktree.projectId;
  }
  const targets = [worktree('first'), worktree('second')] as const;
  const pair: Start = { type: 'workflow.run.start', requestId: randomUUID(), projectId: project.id,
    revisionId: revision(true), input: 'shared input', worktreeProjectIds: targets };
  const serial: Start = { type: 'workflow.run.start', requestId: randomUUID(), projectId: project.id,
    revisionId: revision(false), input: '' };
  const runs = store.workflowRuns;
  function control(runId: string, action: 'pause' | 'resume' | 'cancel') {
    runs.control({ type: 'workflow.run.control', runId, action, requestId: randomUUID(), expectedVersion: runs.get(runId).controlVersion });
  }
  return { store, runs, pair, serial, targets, worktree, control };
}

test('a saved pair without worktrees runs both steps in the current project in order', t => {
  const { runs, store, pair } = fixture(t);
  const request = { ...pair, worktreeProjectIds: undefined };
  const id = runs.start(request);
  assert.equal(runs.start(request), id);
  const chats = new Set<string>();
  for (const step of ['first', 'second']) {
    const event = runs.advance(id, () => false)?.event;
    assert.ok(event);
    assert.equal(event.conversation?.projectId, pair.projectId);
    chats.add(event.turn.conversationId);
    assert.equal(runs.get(id).activations.at(-1)?.nodeId, step);
    assert.equal(runs.advance(id, () => true)?.event, undefined);
    store.append(event.turn.id, step);
    store.state(event.turn.id, 'succeeded');
    runs.advance(id, () => false);
  }
  runs.advance(id, () => false);
  assert.equal(chats.size, 2);
  assert.equal(runs.get(id).status, 'succeeded');
  assert.equal(runs.get(id).parallel, undefined);
  assert.deepEqual(runs.get(id).activations.map(a => a.nodeId), ['start', 'first', 'second', 'end']);
});

test('a failed first task prevents the second project task from starting', t => {
  const { runs, store, pair } = fixture(t);
  const id = runs.start({ ...pair, worktreeProjectIds: undefined });
  const first = runs.advance(id, () => false)?.event;
  assert.ok(first);
  store.state(first.turn.id, 'failed');
  runs.advance(id, () => false);
  assert.equal(runs.get(id).status, 'failed');
  assert.equal(runs.advance(id, () => false), undefined);
  assert.equal(runs.get(id).activations.length, 2);
});

test('parallel worktree assignments and leases are scoped and exact on replay', t => {
  const { runs, pair, serial, targets, worktree, control } = fixture(t);
  assert.throws(() => runs.start({ ...pair, worktreeProjectIds: [targets[0], targets[0]] }), /рабочие копии/i);
  assert.throws(() => runs.start({ ...pair, worktreeProjectIds: [targets[0], worktree('other-cwd', 'b'.repeat(40))] }), /коммит/i);
  assert.throws(() => runs.start({ ...serial, worktreeProjectIds: targets }), /рабочие копии/i);
  const id = runs.start(pair);
  assert.equal(runs.start(pair), id);
  assert.deepEqual(runs.get(id).parallel?.lanes.map(lane => lane.projectId), targets);
  assert.throws(() => runs.start({ ...pair, worktreeProjectIds: [targets[1], targets[0]] }), /requestId/i);
  assert.throws(() => runs.start({ ...pair, requestId: randomUUID() }), /занят/i);
  control(id, 'cancel');
  runs.advance(id, () => false);
  assert.equal(runs.get(id).parallel?.status, 'cancelled');
  assert.equal(runs.worktreeLease(targets[0]), undefined);
  assert.notEqual(runs.start({ ...pair, requestId: randomUUID() }), id);
});

test('a pair reserves both slots, pauses before join and joins in declared order', t => {
  const { runs, store, pair, serial, targets, control } = fixture(t);
  const serialRun = runs.start(serial);
  const serialEvent = runs.advance(serialRun, () => false)?.event;
  assert.ok(serialEvent);
  const id = runs.start(pair);
  assert.equal(runs.advance(id, () => false), undefined);
  store.state(serialEvent.turn.id, 'succeeded');
  runs.advance(serialRun, () => false);
  const batch = runs.advance(id, () => false)?.parallel;
  assert.ok(batch);
  assert.equal(batch.events.length, 2);
  assert.deepEqual(batch.events.map(event => event.conversation?.projectId), targets);
  assert.equal(new Set(batch.conversationIds).size, 2);
  const otherSerial = runs.start({ ...serial, requestId: randomUUID() });
  assert.equal(runs.advance(otherSerial, () => false), undefined);
  const [first, second] = batch.events;
  store.append(second.turn.id, 'finished second lane first');
  store.state(second.turn.id, 'succeeded');
  runs.advance(id, conversationId => conversationId === first.turn.conversationId);
  assert.equal(runs.get(id).activations.some(step => step.kind === 'join'), false);
  assert.equal(runs.advance(otherSerial, () => false), undefined);
  control(id, 'pause');
  store.append(first.turn.id, 'finished first lane last');
  store.state(first.turn.id, 'succeeded');
  runs.advance(id, () => false);
  assert.equal(runs.get(id).status, 'paused');
  assert.equal(runs.get(id).activations.some(step => step.kind === 'join'), false);
  control(id, 'resume');
  runs.advance(id, () => false);
  runs.advance(id, () => false);
  const completed = runs.get(id);
  assert.equal(completed.status, 'succeeded');
  assert.equal(completed.parallel?.status, 'succeeded');
  assert.deepEqual(completed.activations.map(step => step.kind), ['start', 'fanout', 'agent', 'agent', 'join', 'end']);
  const joined = completed.activations.find(step => step.kind === 'join')?.result;
  assert.equal(joined?.format, 'json');
  assert.deepEqual((joined.value as { lanes: { turnId: string }[] }).lanes.map(lane => lane.turnId), [first.turn.id, second.turn.id]);
  assert.equal(runs.worktreeLease(targets[0]), undefined);
  assert.ok(runs.advance(otherSerial, () => false)?.event);
});

test('recovering one dispatched branch suppresses the other queued branch and join', t => {
  const { runs, store, pair, targets } = fixture(t);
  const id = runs.start(pair);
  const dispatch = runs.advance(id, () => false)?.parallel;
  assert.ok(dispatch);
  const [first, second] = dispatch.events;
  store.state(first.turn.id, 'running');
  store.intent(first.turn.id);
  store.recover('Unknown outcome');
  const recovery = runs.advance(id, () => false)?.parallel;
  assert.deepEqual(recovery?.conversationIds, []);
  assert.deepEqual(recovery?.cancelTurns, [{ turnId: second.turn.id, conversationId: second.turn.conversationId }]);
  store.state(second.turn.id, 'cancelled');
  runs.advance(id, () => false);
  const recovered = runs.get(id);
  assert.equal(recovered.status, 'interrupted');
  assert.equal(recovered.parallel?.status, 'interrupted');
  assert.deepEqual(recovered.activations.filter(step => step.kind === 'agent').map(step => step.status), ['interrupted', 'cancelled']);
  assert.equal(recovered.activations.some(step => step.kind === 'join'), false);
  assert.equal(runs.worktreeLease(targets[0]), undefined);
});

test('cancellation targets both active turns and preserves an uncertain outcome', t => {
  const { runs, store, pair, control } = fixture(t);
  const id = runs.start(pair);
  const batch = runs.advance(id, () => false)?.parallel;
  assert.ok(batch);
  const targets = batch.events.map(event => ({ conversationId: event.turn.conversationId, turnId: event.turn.id }));
  for (const { turnId } of targets) {
    store.state(turnId, 'running');
    store.intent(turnId);
  }
  control(id, 'cancel');
  assert.deepEqual(runs.advance(id, () => true)?.parallel?.cancelTurns, targets);
  for (const { turnId } of targets) store.state(turnId, 'cancelling');
  assert.equal(runs.advance(id, () => true), undefined);
  store.state(targets[0].turnId, 'cancelled');
  runs.advance(id, conversationId => conversationId === targets[1].conversationId);
  assert.equal(runs.get(id).status, 'cancelling');
  store.state(targets[1].turnId, 'interrupted', 'Provider delivery no longer observable.');
  runs.advance(id, () => false);
  assert.equal(runs.get(id).status, 'interrupted');
  assert.equal(runs.get(id).parallel?.status, 'interrupted');
});

test('v25 keeps populated v24 workflow foreign keys, row identities, and the legacy serial slot', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY NOT NULL);
    CREATE TABLE workflow_revisions (id TEXT PRIMARY KEY NOT NULL);
    CREATE TABLE turns (id TEXT PRIMARY KEY NOT NULL);
    CREATE TABLE conversations (id TEXT PRIMARY KEY NOT NULL);
  `);
  migrateWorkflowRuns(db);
  migrateWorkflowControl(db);
  migrateWorkflowPredicates(db);
  migrateWorkflowRework(db);
  migrateWorkflowChecks(db);
  migrateArtifacts(db);
  migrateWorkflowResultResolutions(db);
  migrateProjectWorktrees(db);
  const hash = 'a'.repeat(64);
  db.exec(`
    INSERT INTO projects VALUES ('project');
    INSERT INTO workflow_revisions VALUES ('revision');
    INSERT INTO turns VALUES ('turn');
    INSERT INTO workflow_runs (id, project_id, revision_id, request_id, request_hash, status, input, max_activations, created_at, updated_at)
      VALUES ('run','project','revision','request','${hash}','running','input',5,'created','updated');
    INSERT INTO workflow_activations (rowid,id,run_id,node_id,visit_no,label,kind,status)
      VALUES (11,'agent','run','agent',1,'Agent','agent','succeeded'),(21,'replacement','run','agent',2,'Agent','agent','running'),
        (31,'approval','run','approval',1,'Approval','approval','waiting_approval'),(41,'check','run','check',1,'Check','check','failed');
    INSERT INTO workflow_attempts VALUES ('agent',1,'turn');
    INSERT INTO workflow_approvals (id,run_id,activation_id,question,evidence_hash,evidence,version,status)
      VALUES ('approval','run','approval','Approve?','${hash}','{}',1,'pending');
    INSERT INTO workflow_check_executions (activation_id,run_id,node_id,status) VALUES ('check','run','check','block');
    INSERT INTO workflow_reworks VALUES ('rework','run','request','${hash}','agent','turn',1,'replacement','feedback','previous','succeeded','created');
    UPDATE workflow_activations SET superseded_by_rework_id = 'rework' WHERE id = 'agent';
    INSERT INTO workflow_result_resolutions VALUES ('resolution','run','agent','turn','correct','request','${hash}',1,'${hash}','corrected','created');
    INSERT INTO artifact_blobs VALUES ('${hash}',4,'text/plain');
    INSERT INTO artifacts VALUES ('artifact','project','["note.txt"]','run','agent','turn','${hash}','request','${hash}','created');
  `);
  const children = ['workflow_attempts', 'workflow_approvals', 'workflow_check_executions', 'workflow_reworks',
    'workflow_result_resolutions', 'artifacts'];
  const childState = () => children.map(table => ({
    rows: db.prepare(`SELECT rowid,* FROM ${table}`).all(),
    foreignKeys: db.prepare(`PRAGMA foreign_key_list(${table})`).all(),
  }));
  const activationState = () => db.prepare('SELECT rowid,id,kind,status,parked,superseded_by_rework_id FROM workflow_activations').all();
  const before = childState();
  const activations = activationState();
  assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 24);
  db.exec('BEGIN IMMEDIATE');
  migrateWorkflowParallel(db);
  db.exec('COMMIT');
  assert.equal(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys, 1);
  assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 25);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.deepEqual(childState(), before);
  assert.deepEqual(activationState(), activations);
  assert.throws(() => db.exec(`INSERT INTO workflow_activations (id,run_id,node_id,visit_no,label,kind,status)
    VALUES ('too-many-serial','run','unrelated',1,'Another','agent','running')`), /workflow_single_agent/);
});
