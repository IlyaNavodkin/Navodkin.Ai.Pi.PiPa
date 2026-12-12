import assert from 'node:assert/strict';
import { dropChatGroupSchema } from './chat-group-migration-fixture';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { isDesktopRequest, type AgentSettings, type DesktopValue } from '../../packages/contracts';
import { validateWorkflowGraph, workflowPredicateSources, type WorkflowGraph, type WorkflowNode } from '../../packages/contracts/workflow';
import type { WorkflowRun } from '../../packages/contracts/workflow-run';
import { Core } from '../../packages/core/core';
import { CORE_SCHEMA_VERSION, Store } from '../../packages/core/store';

const agent: AgentSettings = {
  name: 'Проверяющий', description: '', avatar: 'grid', avatarTone: 'iris', model: 'default', thinking: 'default',
  instructions: '', piTools: ['read'], mcpTools: [],
};

function fixture(t: TestContext): string {
  const tmp = realpathSync(tmpdir());
  const root = mkdtempSync(join(tmp, 'pi-pa-predicate-'));
  t.after(() => {
    const resolved = realpathSync(root);
    assert.equal(dirname(resolved), tmp);
    assert.ok(basename(resolved).startsWith('pi-pa-predicate-'));
    rmSync(resolved, { recursive: true, force: true, maxRetries: 3 });
  });
  return root;
}

function node(id: string, kind: WorkflowNode['kind'], config: Partial<WorkflowNode> = {}): WorkflowNode {
  return { id, kind, label: id, position: { x: 0, y: 0 }, detail: '', ...config };
}

function inputGraph(): WorkflowGraph {
  return {
    name: 'Проверить ввод', nodes: [
      node('start', 'start'),
      node('condition', 'condition', { predicate: { source: { type: 'run_input' }, operator: 'contains', value: 'align' } }),
      node('check', 'check', { predicate: { source: { type: 'run_input' }, operator: 'equals', value: 'align' } }),
      node('no', 'end'), node('pass', 'end'), node('fail', 'end'), node('block', 'end'),
    ],
    edges: [
      { id: 'a', source: 'start', target: 'condition', branch: 'next' },
      { id: 'b', source: 'condition', target: 'check', branch: 'yes' },
      { id: 'c', source: 'condition', target: 'no', branch: 'no' },
      { id: 'd', source: 'check', target: 'pass', branch: 'pass' },
      { id: 'e', source: 'check', target: 'fail', branch: 'fail' },
      { id: 'f', source: 'check', target: 'block', branch: 'block' },
    ],
  };
}

function agentGraph(agentRevisionId: string, kind: 'check' | 'condition'): WorkflowGraph {
  const routes = kind === 'check' ? ['pass', 'fail', 'block'] as const : ['yes', 'no'] as const;
  return {
    name: `Определить путь ${kind}`,
    nodes: [node('start', 'start'),
      node('select', 'condition', { predicate: { source: { type: 'run_input' }, operator: 'equals', value: 'run agent' } }),
      node('agent', 'agent', { agentRevisionId }),
      node('predicate', kind, { predicate: { source: { type: 'agent_output', nodeId: 'agent' }, operator: 'contains', value: 'accepted' } }),
      ...routes.map(route => node(route, 'end'))],
    edges: [
      { id: 'a', source: 'start', target: 'select', branch: 'next' },
      { id: 'b', source: 'select', target: 'agent', branch: 'yes' },
      { id: 'c', source: 'select', target: 'predicate', branch: 'no' },
      { id: 'd', source: 'agent', target: 'predicate', branch: 'next' },
      ...routes.map(route => ({ id: route, source: 'predicate', target: route, branch: route })),
    ],
  };
}

function publish(store: Store, graph: WorkflowGraph): string {
  const id = randomUUID();
  store.saveWorkflow(id, 0, graph);
  return store.publishWorkflow(id, 1).revisions[0].id;
}

function run(value: DesktopValue): WorkflowRun {
  assert.ok('activations' in value);
  return value;
}

async function settled(core: Core, id: string): Promise<WorkflowRun> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const current = run(await core.handle({ type: 'workflow.run.get', runId: id }));
    if (current.status === 'succeeded' || current.status === 'failed') return current;
    await setTimeout(10);
  }
  assert.fail('Workflow did not settle');
}

test('typed input predicates persist the exact condition and check branches without starting Pi', async (t) => {
  const profile = fixture(t);
  const store = new Store(join(profile, 'state.sqlite'));
  const projectId = store.project(profile, 'Проект').id;
  const revisionId = publish(store, inputGraph());
  store.close();
  const core = new Core(profile, async () => { assert.fail('A deterministic check started Pi'); }, () => {});
  try {
    for (const [input, routes] of [['align', ['yes', 'pass']], ['align suffix', ['yes', 'fail']], ['ALIGN', ['no']]] as const) {
      const request = { type: 'workflow.run.start', projectId, revisionId, requestId: randomUUID(), input } as const;
      const finished = run(await core.handle(request));
      assert.equal(finished.status, 'succeeded');
      assert.deepEqual(finished.activations.flatMap(item => item.branch ? [item.branch] : []), routes);
      assert.equal(finished.activations.at(-1)?.nodeId, routes.at(-1));
      assert.deepEqual(await core.handle(request), finished);
    }
  } finally {
    await core.close();
  }
});

test('a predicate uses only its selected earlier agent result and handles an unvisited branch explicitly', async (t) => {
  const profile = fixture(t);
  const store = new Store(join(profile, 'state.sqlite'));
  const projectId = store.project(profile, 'Проект').id;
  const agentId = randomUUID();
  store.saveAgent(agentId, 0, agent);
  const agentRevisionId = store.publishAgent(agentId, 1).revisions[0].id;
  const checkId = publish(store, agentGraph(agentRevisionId, 'check'));
  const conditionId = publish(store, agentGraph(agentRevisionId, 'condition'));
  store.close();
  let calls = 0;
  const core = new Core(profile, async () => ({
    prompt: async (_message, onText) => { calls++; onText('review accepted'); return { status: 'succeeded' }; },
    abort: async () => {}, close: async () => {},
  }), () => {});
  try {
    const check = run(await core.handle({ type: 'workflow.run.start', projectId, revisionId: checkId, requestId: randomUUID(), input: 'run agent' }));
    const passed = await settled(core, check.id);
    assert.equal(passed.activations.at(-2)?.branch, 'pass');
    assert.equal(calls, 1);
    const blocked = run(await core.handle({ type: 'workflow.run.start', projectId, revisionId: checkId, requestId: randomUUID(), input: 'skip' }));
    assert.equal(blocked.activations.at(-2)?.kind, 'check');
    assert.equal(blocked.activations.at(-2)?.branch, 'block');
    assert.equal(blocked.activations.at(-1)?.nodeId, 'block');
    const failed = run(await core.handle({ type: 'workflow.run.start', projectId, revisionId: conditionId, requestId: randomUUID(), input: 'skip' }));
    assert.equal(failed.status, 'failed');
    assert.equal(failed.activations.at(-1)?.kind, 'condition');
    assert.equal(failed.activations.at(-1)?.branch, undefined);
    assert.match(failed.error ?? '', /результат агента недоступен/);
    assert.equal(calls, 1);
  } finally {
    await core.close();
  }
});

test('drafts keep incomplete predicates and legacy details, while source and comparison validation are explicit', (t) => {
  const store = new Store(join(fixture(t), 'state.sqlite'));
  try {
    const graph = agentGraph('pinned', 'check');
    assert.deepEqual(workflowPredicateSources(graph, 'predicate').map(item => item.id), ['agent']);
    assert.deepEqual(workflowPredicateSources(graph, 'select'), []);
    const invalid = { ...graph, nodes: graph.nodes.map(item => item.id === 'select' ? {
      ...item, predicate: { source: { type: 'agent_output' as const, nodeId: 'agent' }, operator: 'contains' as const, value: '' },
    } : item) };
    const request = { type: 'workflow.save', id: randomUUID(), expectedVersion: 0, graph: invalid } as const;
    assert.ok(isDesktopRequest(request));
    assert.deepEqual(store.saveWorkflow(request.id, 0, invalid).draft, invalid);
    const issues = validateWorkflowGraph(invalid, new Set(['pinned']));
    assert.ok(issues.some(issue => issue.code === 'invalid_predicate_source' && issue.nodeId === 'select'));
    assert.ok(issues.some(issue => issue.code === 'empty_contains_value' && issue.nodeId === 'select'));
    const beyondLimit = { ...invalid, nodes: invalid.nodes.map(item => item.predicate ?
      { ...item, predicate: { ...item.predicate, value: 'x'.repeat(513) } } : item) };
    assert.equal(isDesktopRequest({ ...request, graph: beyondLimit }), false);

    const legacy = inputGraph();
    legacy.nodes = legacy.nodes.map(({ predicate: _predicate, ...item }) => ({ ...item, detail: 'Старый текст проверки' }));
    assert.deepEqual(store.saveWorkflow(request.id, 1, legacy).draft, legacy);
    assert.throws(() => store.publishWorkflow(request.id, 2), /Настройте сравнение/);
  } finally {
    store.close();
  }
});

test('v10 migration keeps existing attempts, approvals and detail-only revisions intact', async (t) => {
  const profile = fixture(t);
  const filename = join(profile, 'state.sqlite');
  const store = new Store(filename);
  const projectId = store.project(profile, 'Проект').id;
  const agentId = randomUUID();
  store.saveAgent(agentId, 0, agent);
  const agentRevisionId = store.publishAgent(agentId, 1).revisions[0].id;
  const graph: WorkflowGraph = {
    name: 'Ревью', nodes: [node('start', 'start'), node('agent', 'agent', { agentRevisionId }), node('gate', 'approval', { detail: 'Принять?' }), node('end', 'end')],
    edges: [{ id: 'a', source: 'start', target: 'agent', branch: 'next' }, { id: 'b', source: 'agent', target: 'gate', branch: 'next' },
      { id: 'c', source: 'gate', target: 'end', branch: 'approve' }, { id: 'd', source: 'gate', target: 'end', branch: 'reject' }],
  };
  const revisionId = publish(store, graph);
  const id = store.workflowRuns.start({ type: 'workflow.run.start', projectId, revisionId, requestId: randomUUID(), input: 'Ввод' });
  const step = store.workflowRuns.advance(id, () => false)?.event;
  assert.ok(step);
  store.append(step.turn.id, 'Проверено.');
  store.state(step.turn.id, 'succeeded');
  store.workflowRuns.advance(id, () => false);
  store.workflowRuns.advance(id, () => false);
  const waiting = store.workflowRuns.get(id);
  assert.equal(waiting.status, 'waiting_approval');

  const legacyRevision = publish(store, inputGraph());
  store.close();
  const legacy = new DatabaseSync(filename);
  const detailOnly = inputGraph();
  detailOnly.nodes = detailOnly.nodes.map(({ predicate: _predicate, ...item }) => ({ ...item, detail: 'Старый текст проверки' }));
  const encoded = JSON.stringify(detailOnly);
  legacy.prepare('UPDATE workflow_revisions SET graph = ?, graph_hash = ? WHERE id = ?')
    .run(encoded, createHash('sha256').update(encoded).digest('hex'), legacyRevision);
  legacy.exec(`${dropChatGroupSchema}DROP TABLE artifacts; DROP TABLE artifact_blobs;
    DROP TABLE mcp_invocations; DROP TABLE mcp_grants;
    DROP TABLE workflow_check_executions; DROP TABLE workflow_check_authorizations;
    DROP INDEX workflow_check_run_approval; ALTER TABLE workflow_runs DROP COLUMN check_approval_id;
    DROP TABLE human_questions; ALTER TABLE workflow_activations DROP COLUMN superseded_by_rework_id; DROP TABLE workflow_reworks;
    DROP TABLE workflow_comments; DROP TABLE IF EXISTS project_file_reverts; DROP TABLE conversation_forks;
    ALTER TABLE workflow_activations DROP COLUMN branch; PRAGMA user_version = 10;`);
  legacy.close();

  const migrated = new Core(profile, async () => { assert.fail('Legacy predicate or migrated approval started Pi'); }, () => {});
  try {
    const restored = run(await migrated.handle({ type: 'workflow.run.get', runId: id }));
    assert.deepEqual(restored, waiting);
    const revision = await migrated.handle({ type: 'workflow.revision.get', revisionId: legacyRevision });
    assert.ok('graph' in revision);
    assert.deepEqual(revision.graph, detailOnly);
    await assert.rejects(migrated.handle({ type: 'workflow.run.start', projectId, revisionId: legacyRevision, requestId: randomUUID(), input: '' }), /Настройте условия/);
    const approval = restored.approvals[0];
    const finished = run(await migrated.handle({ type: 'workflow.approval.decide', approvalId: approval.id, expectedVersion: approval.version,
      evidenceHash: approval.evidenceHash, requestId: randomUUID(), decision: 'approve' }));
    assert.equal(finished.status, 'succeeded');
    assert.equal(finished.activations[1].turnId, step.turn.id);
  } finally {
    await migrated.close();
  }
  const db = new DatabaseSync(filename);
  try {
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, CORE_SCHEMA_VERSION);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    db.close();
  }
});
