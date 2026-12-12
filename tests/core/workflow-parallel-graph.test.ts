import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  findWorkflowParallelBlock, isWorkflowGraph, validateWorkflowGraph, WORKFLOW_OUTPUTS,
  type NodeKind, type WorkflowGraph, type WorkflowNode,
} from '../../packages/contracts/workflow';
import { isWorkflowRunRequest, supportsWorkflowRunGraph } from '../../packages/contracts/workflow-run';

const revisions = new Set(['first-revision', 'second-revision']);

function node(id: string, kind: NodeKind, fields: Partial<WorkflowNode> = {}): WorkflowNode {
  return { id, kind, label: id, detail: '', position: { x: 0, y: 0 }, ...fields };
}

function graph(): WorkflowGraph {
  return { name: 'Two isolated lanes', nodes: [
    node('start', 'start'), node('fork', 'fanout'),
    node('second', 'agent', { agentRevisionId: 'second-revision' }),
    node('first', 'agent', { agentRevisionId: 'first-revision' }),
    node('combine', 'join'), node('end', 'end'),
  ], edges: [
    { id: 'to-fork', source: 'start', target: 'fork', branch: 'next' },
    { id: 'to-second', source: 'fork', target: 'second', branch: 'lane_2' },
    { id: 'to-first', source: 'fork', target: 'first', branch: 'lane_1' },
    { id: 'from-second', source: 'second', target: 'combine', branch: 'next' },
    { id: 'from-first', source: 'first', target: 'combine', branch: 'next' },
    { id: 'to-end', source: 'combine', target: 'end', branch: 'next' },
  ] };
}

function edge(definition: WorkflowGraph, id: string) {
  const found = definition.edges.find(item => item.id === id);
  assert.ok(found);
  return found;
}

function addSerialChoice(definition: WorkflowGraph, alternateTarget: string) {
  definition.nodes.push(node('choose', 'condition', { predicate: { source: { type: 'run_input' }, operator: 'equals', value: 'use both lanes' } }));
  edge(definition, 'to-fork').target = 'choose';
  definition.edges.push({ id: 'chosen', source: 'choose', target: 'fork', branch: 'yes' },
    { id: 'alternate', source: 'choose', target: alternateTarget, branch: 'no' });
}

test('A direct two-agent fanout and terminal join validate in declared lane order', () => {
  const definition = graph();
  assert.deepEqual(WORKFLOW_OUTPUTS.fanout, ['lane_1', 'lane_2']);
  assert.deepEqual(WORKFLOW_OUTPUTS.join, ['next']);
  assert.ok(isWorkflowGraph(definition));
  assert.deepEqual(validateWorkflowGraph(definition, revisions), []);
  assert.equal(supportsWorkflowRunGraph(definition), true);
  const block = findWorkflowParallelBlock(definition);
  assert.equal(block?.fanout.id, 'fork');
  assert.deepEqual(block.agents.map(item => item.id), ['first', 'second']);
  assert.equal(block.join.id, 'combine');
  assert.equal(block.end.id, 'end');
});

test('A shared-browser agent step is rejected in a parallel workflow', () => {
  const definition = graph();
  const step = definition.nodes.find(item => item.id === 'first')!;
  step.browser = true;
  assert.ok(isWorkflowGraph(definition), 'the shape remains editable as a draft');
  assert.deepEqual(validateWorkflowGraph(definition, revisions), [{ code: 'invalid_workflow_browser', nodeId: step.id }]);
});

const invalidBlocks: Record<string, (definition: WorkflowGraph) => void> = {
  'missing pair marker': definition => { definition.nodes = definition.nodes.filter(item => item.id !== 'combine'); },
  'additional fanout': definition => { definition.nodes.push(node('fork-two', 'fanout')); },
  'additional join': definition => { definition.nodes.push(node('combine-two', 'join')); },
  'duplicated lane label': definition => { edge(definition, 'to-second').branch = 'lane_1'; },
  'both lanes entering the same agent': definition => { edge(definition, 'to-second').target = 'first'; },
  'lane entering a non-agent': definition => { edge(definition, 'to-second').target = 'end'; },
  'lane bypasses the common join': definition => { edge(definition, 'from-second').target = 'end'; },
  'other node enters a lane': definition => {
    definition.edges.push({ id: 'side-input', source: 'start', target: 'first', branch: 'next' });
  },
  'other node enters the join': definition => {
    definition.edges.push({ id: 'side-input', source: 'start', target: 'combine', branch: 'next' });
  },
  'additional work appears after join': definition => {
    definition.nodes.push(node('third', 'agent', { agentRevisionId: 'first-revision' }));
    edge(definition, 'to-end').target = 'third';
    definition.edges.push({ id: 'after-third', source: 'third', target: 'end', branch: 'next' });
  },
};

for (const [label, change] of Object.entries(invalidBlocks)) {
  test(`Parallel block rejects ${label}`, () => {
    const definition = graph();
    change(definition);
    assert.ok(isWorkflowGraph(definition), 'the shape remains editable as a draft');
    assert.equal(findWorkflowParallelBlock(definition), undefined);
    assert.equal(supportsWorkflowRunGraph(definition), false);
    assert.ok(validateWorkflowGraph(definition, revisions).some(issue => issue.code === 'invalid_parallel_block'));
  });
}

test('A cycle with a bounded condition still cannot return to a parallel block', () => {
  const definition = graph();
  definition.nodes.push(node('repeat', 'condition', { maxVisits: 2,
    predicate: { source: { type: 'run_input' }, operator: 'equals', value: 'repeat' } }));
  edge(definition, 'to-end').target = 'repeat';
  definition.edges.push({ id: 'return', source: 'repeat', target: 'fork', branch: 'yes' },
    { id: 'exit', source: 'repeat', target: 'end', branch: 'no' });
  assert.ok(isWorkflowGraph(definition));
  assert.equal(findWorkflowParallelBlock(definition), undefined);
  assert.deepEqual(validateWorkflowGraph(definition, revisions).map(issue => issue.code), ['invalid_parallel_block']);
});

test('A serial prefix can choose separate paths only if both lead through the parallel block', () => {
  const definition = graph();
  definition.nodes.push(node('before-fork', 'agent', { agentRevisionId: 'first-revision' }));
  addSerialChoice(definition, 'before-fork');
  definition.edges.push({ id: 'after-prefix', source: 'before-fork', target: 'fork', branch: 'next' });
  assert.ok(findWorkflowParallelBlock(definition));
  assert.deepEqual(validateWorkflowGraph(definition, revisions), []);
});

for (const alternateEnd of [false, true]) {
  test(`A serial branch cannot bypass the join through ${alternateEnd ? 'a second' : 'the same'} end`, () => {
    const definition = graph();
    const target = alternateEnd ? 'bypass-end' : 'end';
    if (alternateEnd) definition.nodes.push(node(target, 'end'));
    addSerialChoice(definition, target);
    assert.ok(isWorkflowGraph(definition));
    assert.equal(findWorkflowParallelBlock(definition), undefined);
    assert.equal(supportsWorkflowRunGraph(definition), false);
    assert.deepEqual(validateWorkflowGraph(definition, revisions).map(issue => issue.code), ['invalid_parallel_block']);
  });
}

test('Serial graph keeps its existing validation and needs no worktree tuple', () => {
  const definition: WorkflowGraph = { name: 'Serial', nodes: [node('start', 'start'),
    node('agent', 'agent', { agentRevisionId: 'first-revision' }), node('end', 'end')], edges: [
    { id: 'one', source: 'start', target: 'agent', branch: 'next' }, { id: 'two', source: 'agent', target: 'end', branch: 'next' },
  ] };
  assert.ok(isWorkflowGraph(definition));
  assert.equal(findWorkflowParallelBlock(definition), undefined);
  assert.equal(supportsWorkflowRunGraph(definition), true);
  assert.deepEqual(validateWorkflowGraph(definition, revisions), []);
  assert.ok(isWorkflowRunRequest({ type: 'workflow.run.start', projectId: 'legacy-project', revisionId: 'revision', requestId: 'request', input: '' }));
});

test('Parallel start accepts exactly two distinct canonical worktree project IDs', () => {
  const start = { type: 'workflow.run.start', projectId: 'project', revisionId: 'revision', requestId: 'request', input: 'task' };
  const first = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
  const second = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';
  assert.ok(isWorkflowRunRequest({ ...start, worktreeProjectIds: [first, second] }));
  assert.ok(isWorkflowRunRequest({ ...start, worktreeProjectIds: [second, first] }));
  for (const invalid of [[], [first], [first, second, first], [first, first], [first, second.toUpperCase()], [first, `${second}\n`],
    [first, '../worktrees'], [first, null], [first, ,], `${first},${second}`, null, { 0: first, 1: second, length: 2 }]) {
    assert.equal(isWorkflowRunRequest({ ...start, worktreeProjectIds: invalid }), false);
  }
});
