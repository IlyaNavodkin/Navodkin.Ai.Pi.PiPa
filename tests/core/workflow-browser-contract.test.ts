import assert from 'node:assert/strict';
import test from 'node:test';
import { isBrowserCommand, isBrowserInputScope } from '../../packages/contracts/browser';
import { isWorkflowGraph, type WorkflowNode } from '../../packages/contracts/workflow';

const agent: WorkflowNode = { id: 'step', kind: 'agent', label: 'Поиск', detail: 'Открой страницу',
  agentRevisionId: 'published-agent', resultFormat: 'text', position: { x: 0, y: 0 } };

test('a workflow browser opt-in is accepted only as true on an agent node', () => {
  const graph = (node: unknown) => ({ name: 'Поиск в браузере', nodes: [node], edges: [] });
  assert.ok(isWorkflowGraph(graph(agent)));
  assert.ok(isWorkflowGraph(graph({ ...agent, browser: true })));
  assert.equal(isWorkflowGraph(graph({ ...agent, browser: false })), false);
  assert.equal(isWorkflowGraph(graph({ ...agent, browser: 'true' })), false);
  assert.equal(isWorkflowGraph(graph({ id: 'gate', kind: 'approval', label: 'Решение', detail: 'Готово?',
    position: { x: 0, y: 0 }, browser: true })), false);
});

test('native browser scope requires both project and conversation identities', () => {
  const projectId = 'c3f5e193-56b5-48a7-b38b-dea50ff0e1c4';
  const conversationId = '6b3d2c68-4f4c-4a84-8f02-dbc7d7e69da8';
  assert.equal(isBrowserInputScope({ projectId, conversationId }), true);
  assert.equal(isBrowserInputScope({ projectId }), false);
  assert.equal(isBrowserInputScope({ projectId, conversationId: 'other' }), false);
  assert.equal(isBrowserInputScope(null), false);
});

test('browser layouts carry navigation permission independently from native input', () => {
  const layout = { type: 'layout', projectId: 'c3f5e193-56b5-48a7-b38b-dea50ff0e1c4',
    conversationId: '6b3d2c68-4f4c-4a84-8f02-dbc7d7e69da8', bounds: { x: 0, y: 1, width: 20, height: 20 } };
  assert.ok(isBrowserCommand(layout));
  assert.ok(isBrowserCommand({ ...layout, canNavigate: true, canControl: false }));
  assert.equal(isBrowserCommand({ ...layout, canNavigate: 'true', canControl: false }), false);
});
