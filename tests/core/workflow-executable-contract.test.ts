import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isWorkflowGraph, validateWorkflowGraph, type WorkflowGraph, type WorkflowNode } from '../../packages/contracts/workflow';
import { isWorkflowRunRequest, supportsWorkflowRunGraph } from '../../packages/contracts/workflow-run';

const executableCheck = { executable: 'C:\\Build Tools\\fixture.exe', args: ['', 'два слова', '& echo literal'], timeoutMs: 2000 };
const predicate = { source: { type: 'run_input' as const }, operator: 'equals' as const, value: '' };

function graph(node: Partial<WorkflowNode>): WorkflowGraph {
  return {
    name: 'Проверка',
    nodes: [
      { id: 'start', kind: 'start', label: 'Начало', position: { x: 0, y: 1 }, detail: '' },
      { id: 'check', kind: 'check', label: 'Тесты', position: { x: 10, y: 1 }, detail: '', ...node },
      { id: 'end', kind: 'end', label: 'Финиш', position: { x: 20, y: 1 }, detail: '' },
    ],
    edges: [
      { id: 'next', source: 'start', target: 'check', branch: 'next' },
      ...(['pass', 'fail', 'block'] as const).map(branch => ({ id: branch, source: 'check', target: 'end', branch })),
    ],
  };
}

test('executable checks preserve literal arguments and coexist with legacy predicate checks', () => {
  for (const settings of [{ predicate }, { executableCheck }]) {
    const revision = graph(settings);
    assert.ok(isWorkflowGraph(revision));
    assert.deepEqual(validateWorkflowGraph(revision, new Set()), []);
    assert.ok(supportsWorkflowRunGraph(revision));
  }
});

test('only a check can declare an executable and its mode is exclusive', () => {
  assert.equal(isWorkflowGraph(graph({ executableCheck, predicate })), false);
  assert.equal(isWorkflowGraph(graph({ kind: 'condition', executableCheck })), false);
  assert.equal(isWorkflowGraph(graph({ executableCheck: { ...executableCheck, args: ['bad\0value'] } })), false);
  assert.equal(isWorkflowGraph(graph({ executableCheck: { ...executableCheck, timeoutMs: 120001 } })), false);
  const draft = graph({ executableCheck: { ...executableCheck, executable: 'npm.cmd' } });
  assert.ok(isWorkflowGraph(draft));
  assert.ok(validateWorkflowGraph(draft, new Set()).some(issue => issue.code === 'invalid_executable_check'));
  assert.equal(supportsWorkflowRunGraph(draft), false);
});

test('check preparation and optional start approval are validated at the IPC boundary', () => {
  const prepare = { type: 'workflow.run.prepareChecks', projectId: 'project', revisionId: 'revision' };
  assert.ok(isWorkflowRunRequest(prepare));
  assert.equal(isWorkflowRunRequest({ ...prepare, revisionId: '' }), false);
  const start = { ...prepare, type: 'workflow.run.start', requestId: 'request', input: '' };
  assert.ok(isWorkflowRunRequest(start));
  assert.ok(isWorkflowRunRequest({ ...start, checkApprovalId: 'approved' }));
  assert.equal(isWorkflowRunRequest({ ...start, checkApprovalId: true }), false);
  assert.ok(isWorkflowRunRequest({ type: 'workflow.check.output', runId: 'run', activationId: 'check' }));
  assert.equal(isWorkflowRunRequest({ type: 'workflow.check.output', runId: 'run' }), false);
});
