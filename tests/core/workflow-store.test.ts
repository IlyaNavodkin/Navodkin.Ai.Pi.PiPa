import assert from 'node:assert/strict';
import { dropChatGroupSchema } from './chat-group-migration-fixture';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { isDesktopRequest, type AgentSettings } from '../../packages/contracts';
import { validateWorkflowGraph, workflowReviewPath, workflowReviewSources, type WorkflowGraph } from '../../packages/contracts/workflow';
import { Core } from '../../packages/core/core';
import { CORE_SCHEMA_VERSION, Store } from '../../packages/core/store';

const agent: AgentSettings = {
  name: 'Рецензент', description: '', avatar: 'grid', avatarTone: 'iris', model: 'default', thinking: 'default',
  instructions: 'Проверь изменения.', piTools: ['read'], mcpTools: [],
};

function fixture(t: TestContext): string {
  const tmp = realpathSync(tmpdir());
  const root = mkdtempSync(join(tmp, 'pi-pa-workflow-test-'));
  t.after(() => {
    const resolved = realpathSync(root);
    assert.equal(dirname(resolved), tmp);
    assert.ok(basename(resolved).startsWith('pi-pa-workflow-test-'));
    rmSync(resolved, { recursive: true, force: true, maxRetries: 3 });
  });
  return root;
}

function graph(agentRevisionId: string): WorkflowGraph {
  return {
    name: 'Проверка',
    nodes: [
      { id: 'start', kind: 'start', label: 'Старт', position: { x: 0, y: 1 }, detail: '' },
      { id: 'agent', kind: 'agent', label: 'Рецензент', position: { x: 10, y: 1 }, detail: 'Проверь изменения.', agentRevisionId, resultFormat: 'verdict' },
      { id: 'check', kind: 'check', label: 'Проверка', position: { x: 20, y: 1 }, detail: 'Проверка проекта',
        predicate: { source: { type: 'agent_output', nodeId: 'agent' }, operator: 'contains', value: 'Изменено' } },
      { id: 'condition', kind: 'condition', label: 'Условие', position: { x: 30, y: 1 }, detail: 'Сделаны изменения?',
        predicate: { source: { type: 'run_input' }, operator: 'equals', value: 'проверка' } },
      { id: 'approval', kind: 'approval', label: 'Подтверждение', position: { x: 40, y: 1 }, detail: 'Принять изменения?' },
      { id: 'end', kind: 'end', label: 'Финиш', position: { x: 50, y: 1 }, detail: '' },
    ],
    edges: [
      { id: 'a', source: 'start', target: 'agent', branch: 'next' },
      { id: 'b', source: 'agent', target: 'check', branch: 'next' },
      { id: 'c', source: 'check', target: 'condition', branch: 'pass' },
      { id: 'd', source: 'check', target: 'end', branch: 'fail' },
      { id: 'e', source: 'check', target: 'end', branch: 'block' },
      { id: 'f', source: 'condition', target: 'approval', branch: 'yes' },
      { id: 'g', source: 'condition', target: 'end', branch: 'no' },
      { id: 'h', source: 'approval', target: 'end', branch: 'approve' },
      { id: 'i', source: 'approval', target: 'end', branch: 'reject' },
    ],
  };
}

function reviewGraph(agentRevisionId: string) {
  const original = graph(agentRevisionId);
  const reviewer = { ...original.nodes[1], reviewRetry: { maxAttempts: 3, reworkNodeId: 'writer' } };
  return {
    ...original,
    nodes: [original.nodes[0], reviewer, { ...reviewer, id: 'writer', label: 'Автор', resultFormat: 'text' as const, reviewRetry: undefined },
      ...original.nodes.slice(2)],
    edges: [{ ...original.edges[0], target: 'writer' },
      { id: 'writer-review', source: 'writer', target: reviewer.id, branch: 'next' as const }, ...original.edges.slice(1)],
  };
}

function reviewChain(agentRevisionId: string): WorkflowGraph {
  const definition = reviewGraph(agentRevisionId);
  return {
    ...definition,
    nodes: [...definition.nodes, { ...definition.nodes[2], id: 'revision', label: 'Доработка' }],
    edges: [...definition.edges.map(edge => edge.id === 'writer-review' ? { ...edge, target: 'revision' } : edge),
      { id: 'revision-review', source: 'revision', target: 'agent', branch: 'next' }],
  };
}

test('workflow examples are idempotent and preserve edited drafts without starting Pi',async t=>{
  assert.equal(isDesktopRequest({type:'workflow.example.install',id:'../project',locale:'ru'}),false);
  const core=new Core(fixture(t),async()=>{throw Error('No prompts')},()=>{});
  try{
    for(const id of ['release','approval','parallel','jokes'] as const){
      const result=await core.handle({type:'workflow.example.install',id,locale:'en'});
      assert.ok('examples' in result);
      const {workflowId}=result.examples[0];
      const list=await core.handle({type:'workflow.list'});
      assert.ok('workflows' in list);
      const example=list.workflows.find(w=>w.id===workflowId)!;
      assert.equal(example.revisions.length,1);
      await core.handle({type:'workflow.save',id:workflowId,graph:{...example.draft,name:'Edited '+id},expectedVersion:1});
      assert.deepEqual(await core.handle({type:'workflow.example.install',id,locale:'ru'}),result);
    }
    const list=await core.handle({type:'workflow.list'});
    assert.ok('workflows' in list&&list.workflows.length===4&&list.workflows.every(w=>w.draft.name.startsWith('Edited ')));
    const agents=await core.handle({type:'agent.list'});
    assert.ok('agents' in agents&&agents.agents.length===10&&agents.agents.every(a=>a.draft.piTools.length===0));
  }finally{await core.close()}
});

test('Core saves and publishes immutable workflow revisions with versioned retries', async (t) => {
  const profile = fixture(t);
  const openPi = async () => { throw new Error('Workflow storage must not start Pi'); };
  const firstCore = new Core(profile, openPi, () => undefined);
  const id = randomUUID();
  const agentId = randomUUID();
  let firstRevision;
  let secondRevision;
  try {
    await firstCore.handle({ type: 'agent.save', id: agentId, expectedVersion: 0, settings: agent });
    const publishedAgent = await firstCore.handle({ type: 'agent.publish', id: agentId, expectedVersion: 1 });
    assert.ok('revisions' in publishedAgent && 'settings' in publishedAgent.revisions[0]);
    const agentRevisionId = publishedAgent.revisions[0].id;
    const original = graph(agentRevisionId);
    const request = { type: 'workflow.save', id, expectedVersion: 0, graph: original } as const;
    assert.ok(isDesktopRequest(request));
    const saved = await firstCore.handle(request);
    assert.deepEqual(saved, { id, draftVersion: 1, draft: original, revisions: [] });
    const { name, nodes, edges } = original;
    assert.deepEqual(await firstCore.handle({ ...request, graph: { edges, nodes, name } }), saved);
    await assert.rejects(firstCore.handle({ ...request, graph: { ...original, name: 'Устаревший черновик' } }), /черновик/i);

    const published = await firstCore.handle({ type: 'workflow.publish', id, expectedVersion: 1 });
    assert.ok('revisions' in published && 'draftVersion' in published.revisions[0]);
    assert.deepEqual(await firstCore.handle({ type: 'workflow.publish', id, expectedVersion: 1 }), published);
    firstRevision = { ...published.revisions[0], workflowId: id, graph: original };

    await firstCore.handle({ type: 'agent.save', id: agentId, expectedVersion: 1, settings: { ...agent, instructions: 'Вторая версия.' } });
    const newerAgent = await firstCore.handle({ type: 'agent.publish', id: agentId, expectedVersion: 2 });
    assert.ok('revisions' in newerAgent && 'settings' in newerAgent.revisions[1]);
    const updated = { ...reviewChain(newerAgent.revisions[1].id), name: 'Новая проверка' };
    const updatedRequest = { ...request, expectedVersion: 1, graph: updated };
    const savedUpdated = await firstCore.handle(updatedRequest);
    assert.ok('draft' in savedUpdated && 'nodes' in savedUpdated.draft);
    assert.deepEqual(savedUpdated.draft.nodes[1], updated.nodes[1]);
    const reordered = { ...updated, nodes: updated.nodes.map(node => node.reviewRetry
      ? { ...node, reviewRetry: { reworkNodeId: node.reviewRetry.reworkNodeId, maxAttempts: node.reviewRetry.maxAttempts } } : node) };
    assert.deepEqual(await firstCore.handle({ ...updatedRequest, graph: reordered }), savedUpdated);
    await assert.rejects(firstCore.handle({ type: 'workflow.publish', id, expectedVersion: 1 }), /черновик/i);
    const second = await firstCore.handle({ type: 'workflow.publish', id, expectedVersion: 2 });
    assert.ok('revisions' in second && 'draftVersion' in second.revisions[1]);
    assert.notEqual(second.revisions[1].id, firstRevision.id);
    assert.equal(second.revisions[1].number, 2);
    secondRevision = { ...second.revisions[1], workflowId: id, graph: savedUpdated.draft };
  } finally {
    await firstCore.close();
  }

  const reopened = new Core(profile, openPi, () => undefined);
  try {
    assert.deepEqual(await reopened.handle({ type: 'workflow.revision.get', revisionId: firstRevision.id }), firstRevision);
    assert.deepEqual(await reopened.handle({ type: 'workflow.revision.get', revisionId: secondRevision.id }), secondRevision);
    const list = await reopened.handle({ type: 'workflow.list' });
    assert.ok('workflows' in list);
    assert.equal(list.workflows.length, 1);
    assert.equal(list.workflows[0].draftVersion, 2);
    assert.equal(list.workflows[0].revisions.length, 2);
    assert.ok(list.workflows[0].revisions.every(revision => !('graph' in revision)));
  } finally {
    await reopened.close();
  }
});

test('review retry accepts bounded verdict policies with exactly one direct writer predecessor', () => {
  const known = new Set(['published']);
  const valid = reviewGraph('published');
  const [start, reviewer, ...others] = valid.nodes;
  const request = (node: object) => ({ type: 'workflow.save', id: 'review', expectedVersion: 0,
    graph: { ...valid, nodes: [start, { ...reviewer, ...node }, ...others] } });
  assert.deepEqual(validateWorkflowGraph(valid, known), []);
  assert.deepEqual(workflowReviewSources(valid, reviewer.id).map(node => node.id), ['writer']);
  for (const maxAttempts of [2, 8]) {
    assert.equal(isDesktopRequest(request({ reviewRetry: { maxAttempts, reworkNodeId: 'writer' } })), true);
  }
  for (const maxAttempts of [0, 1, 2.5, 9, '3']) {
    assert.equal(isDesktopRequest(request({ reviewRetry: { maxAttempts, reworkNodeId: 'writer' } })), false);
  }
  assert.equal(isDesktopRequest(request({ reviewPolicy: 'require_pass' })), false);
  assert.equal(isDesktopRequest(request({ resultFormat: 'text' })), false);
  assert.equal(isDesktopRequest(request({ kind: 'approval' })), false);
  assert.equal(isDesktopRequest(request({ reviewRetry: { ...reviewer.reviewRetry, source: 'ambient' } })), false);

  const issue = { code: 'invalid_review_retry', nodeId: reviewer.id };
  const invalid = (candidate: WorkflowGraph) => validateWorkflowGraph(candidate, known).some(problem =>
    problem.code === issue.code && problem.nodeId === issue.nodeId);
  for (const reworkNodeId of [reviewer.id, 'start', 'missing']) {
    const nodes = [start, { ...reviewer, reviewRetry: { maxAttempts: 3, reworkNodeId } }, ...others];
    assert.ok(invalid({ ...valid, nodes }));
  }
  const ambiguous = { ...valid, edges: valid.edges.map(edge => edge.id === 'g' ? { ...edge, target: reviewer.id } : edge) };
  assert.ok(invalid(ambiguous));
  assert.deepEqual(workflowReviewSources(ambiguous, reviewer.id), []);
  for (const agentId of ['writer', reviewer.id]) {
    const limited = { ...valid, nodes: valid.nodes.map(node => node.id === agentId ? { ...node, maxVisits: 2 } : node) };
    assert.ok(invalid(limited));
  }
  const explicitReturn = { ...valid, nodes: valid.nodes.map(node => node.id === 'writer' ? { ...node, maxVisits: 3 } : node),
    edges: valid.edges.map(edge => edge.id === 'g' ? { ...edge, target: 'writer' } : edge) };
  assert.deepEqual(validateWorkflowGraph(explicitReturn, known), [issue]);

  const firstWriter = { ...others[0], id: 'first-writer' };
  const nested = { ...valid, nodes: [...valid.nodes.map(node => node.id === 'writer'
    ? { ...node, resultFormat: 'verdict' as const, reviewRetry: { maxAttempts: 2, reworkNodeId: firstWriter.id } }
    : node), firstWriter],
  edges: [...valid.edges.map(edge => edge.target === 'writer' ? { ...edge, target: firstWriter.id } : edge),
    { id: 'first-writer-review', source: firstWriter.id, target: 'writer', branch: 'next' as const }] };
  assert.deepEqual(workflowReviewPath(nested, reviewer.id, 'writer'), []);
  assert.deepEqual(validateWorkflowGraph(nested, known), [issue]);
});

test('review retry can select any earlier agent on a consecutive path and checks every visit limit', () => {
  const definition = reviewChain('published');
  const known = new Set(['published']);
  assert.deepEqual(workflowReviewSources(definition, 'agent').map(node => node.id), ['revision', 'writer']);
  assert.deepEqual(workflowReviewPath(definition, 'agent', 'writer').map(node => node.id), ['writer', 'revision', 'agent']);
  assert.deepEqual(workflowReviewPath(definition, 'agent', 'revision').map(node => node.id), ['revision', 'agent']);
  assert.deepEqual(workflowReviewPath(definition, 'agent', 'agent'), []);
  assert.deepEqual(workflowReviewPath(definition, 'agent', 'check'), []);
  assert.deepEqual(validateWorkflowGraph(definition, known), []);
  for (const id of ['writer', 'revision', 'agent']) {
    const limited = { ...definition, nodes: definition.nodes.map(node => node.id === id ? { ...node, maxVisits: 2 } : node) };
    assert.deepEqual(validateWorkflowGraph(limited, known), [{ code: 'invalid_review_retry', nodeId: 'agent' }]);
  }
});

test('review retry stops where a non-agent or merge interrupts the chain and excludes explicit returns', () => {
  const definition = reviewChain('published');
  const known = new Set(['published']);
  const branched: WorkflowGraph = { ...definition,
    nodes: [...definition.nodes, { ...definition.nodes.find(node => node.id === 'condition')!, id: 'choose' }],
    edges: [...definition.edges.map(edge => edge.id === 'writer-review' ? { ...edge, target: 'choose' } : edge),
      { id: 'choose-yes', source: 'choose', target: 'revision', branch: 'yes' },
      { id: 'choose-no', source: 'choose', target: 'revision', branch: 'no' }] };
  assert.deepEqual(workflowReviewSources(branched, 'agent').map(node => node.id), ['revision']);
  assert.deepEqual(workflowReviewPath(branched, 'agent', 'writer'), []);
  assert.deepEqual(validateWorkflowGraph(branched, known), [{ code: 'invalid_review_retry', nodeId: 'agent' }]);
  const nearest = { ...branched, nodes: branched.nodes.map(node => node.id === 'agent'
    ? { ...node, reviewRetry: { maxAttempts: 3, reworkNodeId: 'revision' } } : node) };
  assert.deepEqual(validateWorkflowGraph(nearest, known), []);

  const forked: WorkflowGraph = { ...definition,
    edges: [...definition.edges, { id: 'alternate-revision', source: 'revision', target: 'end', branch: 'next' }] };
  assert.deepEqual(workflowReviewSources(forked, 'agent'), []);
  assert.ok(validateWorkflowGraph(forked, known).some(issue => issue.code === 'invalid_review_retry' && issue.nodeId === 'agent'));

  const explicitReturn = { ...definition, nodes: definition.nodes.map(node => node.id === 'writer' ? { ...node, maxVisits: 4 } : node),
    edges: definition.edges.map(edge => edge.id === 'g' ? { ...edge, target: 'writer' } : edge) };
  assert.deepEqual(workflowReviewSources(explicitReturn, 'agent'), []);
  assert.deepEqual(workflowReviewPath(explicitReturn, 'agent', 'writer'), []);
  assert.deepEqual(validateWorkflowGraph(explicitReturn, known), [{ code: 'invalid_review_retry', nodeId: 'agent' }]);
});

test('independent reviewers can publish overlapping paths back to the same writer', t => {
  const store = new Store(join(fixture(t), 'state.sqlite'));
  try {
    const agentId = randomUUID();
    store.saveAgent(agentId, 0, agent);
    const { id: agentRevisionId } = store.publishAgent(agentId, 1).revisions[0];
    const definition = reviewGraph(agentRevisionId);
    const editor = { ...definition.nodes[1], label: 'Редактор' };
    const proofreader = { ...editor, id: 'proofreader', label: 'Корректор', reviewRetry: { maxAttempts: 2, reworkNodeId: 'writer' } };
    const shared: WorkflowGraph = { ...definition, nodes: [definition.nodes[0], editor, ...definition.nodes.slice(2), proofreader],
      edges: [...definition.edges.map(edge => edge.id === 'b' ? { ...edge, target: proofreader.id } : edge),
        { id: 'proofreader-check', source: proofreader.id, target: 'check', branch: 'next' }] };
    assert.deepEqual(workflowReviewSources(shared, proofreader.id).map(node => node.id), ['writer']);
    assert.deepEqual(workflowReviewPath(shared, proofreader.id, 'writer').map(node => node.id), ['writer', editor.id, proofreader.id]);
    assert.deepEqual(workflowReviewPath(shared, proofreader.id, editor.id), []);
    const limited = { ...shared, nodes: shared.nodes.map(node => node.id === editor.id ? { ...node, maxVisits: 3 }
      : node.id === proofreader.id ? { ...node, reviewRetry: { maxAttempts: 4, reworkNodeId: 'writer' } } : node) };
    assert.deepEqual(validateWorkflowGraph(limited, new Set([agentRevisionId])), [{ code: 'invalid_review_retry', nodeId: proofreader.id }]);

    const id = randomUUID();
    store.saveWorkflow(id, 0, shared);
    const first = store.publishWorkflow(id, 1).revisions[0];
    const retargeted = { ...shared, nodes: shared.nodes.map(node => node.id === proofreader.id
      ? { ...node, reviewRetry: { maxAttempts: 2, reworkNodeId: editor.id } } : node) };
    store.saveWorkflow(id, 1, retargeted);
    assert.throws(() => store.publishWorkflow(id, 2), /Корректор/);
    assert.deepEqual(store.workflowRevision(first.id).graph.nodes.find(node => node.id === proofreader.id)?.reviewRetry, proofreader.reviewRetry);
    assert.deepEqual(store.workflowRevision(first.id).graph.nodes.find(node => node.id === editor.id)?.reviewRetry, editor.reviewRetry);
  } finally { store.close(); }
});

test('drafts may be incomplete while Core rejects invalid or unpinned published graphs', (t) => {
  const store = new Store(join(fixture(t), 'state.sqlite'));
  const id = randomUUID();
  const unpublished = graph('unpublished');
  try {
    const invalid = { ...unpublished, nodes: [] };
    assert.equal(store.saveWorkflow(id, 0, invalid).draftVersion, 1);
    assert.throws(() => store.publishWorkflow(id, 1), /Старт/);
    assert.equal(store.saveWorkflow(id, 1, unpublished).draftVersion, 2);
    assert.throws(() => store.publishWorkflow(id, 2), /опубликованную ревизию/);
    assert.deepEqual(store.listWorkflows()[0].revisions, []);
  } finally {
    store.close();
  }
});

test('workflow validation associates incompatible edges, cycles and disconnected nodes with graph elements', () => {
  const valid = graph('published');
  const known = new Set(['published']);
  assert.deepEqual(validateWorkflowGraph(valid, known), []);

  const broken: WorkflowGraph = {
    ...valid,
    nodes: [...valid.nodes, { id: 'unreachable', kind: 'end', label: 'Сирота', position: { x: 1, y: 2 }, detail: '' }],
    edges: valid.edges.map(edge => edge.id === 'a' ? { ...edge, branch: 'pass' }
      : edge.id === 'f' ? { ...edge, target: 'check' } : edge),
  };
  const problems = validateWorkflowGraph(broken, known);
  assert.ok(problems.some(issue => issue.code === 'invalid_edge' && issue.edgeId === 'a'));
  assert.ok(problems.some(issue => issue.code === 'cycle' && issue.edgeId === 'f'));
  assert.ok(problems.some(issue => issue.code === 'unreachable' && issue.nodeId === 'unreachable'));
  const wrongCoordinates = { ...valid, nodes: [{ ...valid.nodes[0], position: { x: Infinity, y: 0 } }] };
  assert.equal(isDesktopRequest({ type: 'workflow.save', id: 'sample', expectedVersion: 0, graph: wrongCoordinates }), false);
});

test('bounded workflow publication preserves the limit and rejects a bypass cycle', (t) => {
  const store = new Store(join(fixture(t), 'state.sqlite'));
  try {
    const agentId = randomUUID();
    store.saveAgent(agentId, 0, agent);
    const agentRevision = store.publishAgent(agentId, 1).revisions[0];
    const known = new Set([agentRevision.id]);
    const current = graph(agentRevision.id);
    current.edges.find(edge => edge.id === 'd')!.target = 'agent';
    assert.ok(validateWorkflowGraph(current, known).some(issue => issue.code === 'cycle'));
    current.nodes.find(node => node.id === 'agent')!.maxVisits = 2;
    assert.deepEqual(validateWorkflowGraph(current, known), []);
    const id = randomUUID();
    const saved = store.saveWorkflow(id, 0, current);
    const chosen = store.publishWorkflow(id, saved.draftVersion).revisions[0];
    assert.equal(store.workflowRevision(chosen.id).graph.nodes.find(node => node.id === 'agent')?.maxVisits, 2);
    current.edges.find(edge => edge.id === 'g')!.target = 'check';
    assert.ok(validateWorkflowGraph(current, known).some(issue => issue.code === 'cycle'));
    const command = { type: 'workflow.save', id: 'loop', expectedVersion: 0, graph: current };
    assert.equal(isDesktopRequest(command), true);
    current.nodes.find(node => node.id === 'agent')!.maxVisits = 9;
    assert.equal(isDesktopRequest(command), false);
  } finally { store.close(); }
});

test('migration from v6 preserves chat configuration, runtime fence, browser outcomes and request deduplication', (t) => {
  const filename = join(fixture(t), 'state.sqlite');
  const old = new Store(filename);
  const project = old.project('project-v6', 'Project v6');
  const conversation = old.newConversation(project.id);
  const config = { version: 1, model: 'demo/model', thinking: 'off' };
  old.configureConversation(conversation.id, 0, config.model, config.thinking);
  const turn = old.enqueue(conversation.id, 'legacy', 'Legacy message').turn;
  old.applyConversationConfig(turn.id, config);
  old.append(turn.id, 'Legacy answer');
  old.state(turn.id, 'succeeded');
  old.setConversationRuntimeFence(conversation.id, 'blocked');
  const actionId = randomUUID();
  old.browserIntent(turn.id, { type: 'input', projectId: project.id, conversationId: conversation.id, actionId,
    target: { tabId: 'tab', documentId: 'doc', snapshotId: 'snap', ref: 'e1' }, operation: { kind: 'click' } });
  assert.equal(old.browserDispatch(actionId, turn.id), true);
  assert.equal(old.browserOutcome(actionId, 'applied'), 'applied');
  const before=old.snapshot();
  const snapshot={...before,turns:before.turns.map(({feed:_feed,...turn})=>turn)};
  old.close();

  const raw = new DatabaseSync(filename);
  raw.exec(`${dropChatGroupSchema}DROP TABLE artifacts; DROP TABLE artifact_blobs;
    DROP TABLE mcp_invocations; DROP TABLE mcp_grants;
    DROP TABLE workflow_check_executions; DROP TABLE workflow_check_authorizations;
    DROP INDEX workflow_check_run_approval; ALTER TABLE workflow_runs DROP COLUMN check_approval_id;
    DROP TABLE human_questions; ALTER TABLE workflow_activations DROP COLUMN superseded_by_rework_id; DROP TABLE workflow_reworks;
    DROP TABLE workflow_comments; DROP TABLE IF EXISTS project_file_reverts;
    DROP TABLE conversation_forks; DROP TABLE workflow_run_controls; DROP TABLE workflow_approvals; DROP TABLE workflow_attempts; DROP TABLE workflow_activations;
    ALTER TABLE conversations DROP COLUMN managed_workflow_run_id;
    ALTER TABLE turns DROP COLUMN file_attachments;
    DROP TABLE workflow_runs; DROP TABLE workflow_revisions; DROP TABLE workflow_definitions; PRAGMA user_version = 6;`);
  raw.close();

  const migrated = new Store(filename);
  try {
    assert.deepEqual(migrated.snapshot(), snapshot);
    assert.deepEqual(migrated.listWorkflows(), []);
    assert.equal(migrated.enqueue(conversation.id, 'legacy', 'Legacy message').turn.id, turn.id);
    assert.equal(migrated.browserOutcome(actionId), 'applied');
    assert.equal(migrated.blocked(conversation.id), true);
  } finally {
    migrated.close();
  }
  const check = new DatabaseSync(filename);
  try {
    assert.equal(check.prepare('PRAGMA user_version').get()?.user_version, CORE_SCHEMA_VERSION);
    assert.deepEqual(check.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    check.close();
  }
});
