import assert from 'node:assert/strict';
import test from 'node:test';
import type { WorkflowGraph, WorkflowIssue } from '../../packages/contracts/workflow';
import { formatWorkflowIssue, workflowEditorMessages } from '../../apps/desktop/renderer/workflows/workflow-editor-messages';
import { workflowRunMessages } from '../../apps/desktop/renderer/workflows/workflow-run-messages';

const graph: WorkflowGraph = {
  name: 'Граф для теста',
  nodes: [{ id: 'check-1', kind: 'check', label: 'Проверка проекта', detail: '', position: { x: 0, y: 0 } }],
  edges: [],
};

test('workflows localize validation by code and keep the original node label', () => {
  const missing: WorkflowIssue = { code: 'missing_branch', nodeId: 'check-1', branch: 'pass' };
  assert.equal(formatWorkflowIssue(missing, graph, 'ru'), 'Соедините выход «pass» узла «Проверка проекта».');
  assert.equal(formatWorkflowIssue(missing, graph, 'en'), 'Connect output “Pass” of node “Проверка проекта”.');
  assert.equal(formatWorkflowIssue({ code: 'missing_name' }, graph, 'en'), 'Enter a workflow name.');
  assert.equal(workflowEditorMessages.en.canvas.aria['controls.zoomIn.ariaLabel'], 'Zoom in');
});

test('workflow status labels distinguish pass, fail, block and an unknown outcome', () => {
  for (const messages of Object.values(workflowRunMessages)) {
    const { pass, fail, block, unknown } = messages.execution.status;
    assert.equal(new Set([pass, fail, block, unknown]).size, 4);
    assert.notEqual(messages.status.failed, messages.status.interrupted);
    assert.notEqual(messages.questions.status.answered, messages.questions.status.unknown);
  }
});

test('workflow result recovery keeps partial results distinct from success and failures', () => {
  assert.equal(workflowRunMessages.ru.status.accepted_partial, 'Принят частичный результат');
  assert.equal(workflowRunMessages.en.status.accepted_partial, 'Partial result accepted');
  for (const locale of ['ru', 'en'] as const) {
    const { status, resultResolution } = workflowRunMessages[locale];
    assert.equal(new Set([status.accepted_partial, status.succeeded, status.failed]).size, 3);
    assert.notEqual(resultResolution.original, resultResolution.corrected);
    assert.match(resultResolution.acceptHint, /FAIL/);
    assert.match(workflowEditorMessages[locale].inspector.requirePassHint, /FAIL.*BLOCK/);
  }
});

test('review retry labels describe the predecessor and the total attempt budget in both languages', () => {
  const review = { ...graph, nodes: [{ ...graph.nodes[0], kind: 'agent', label: 'Сверка изменений' }] } satisfies WorkflowGraph;
  const issue: WorkflowIssue = { code: 'invalid_review_retry', nodeId: 'check-1' };
  for (const locale of ['ru', 'en'] as const) {
    const { canvas, inspector } = workflowEditorMessages[locale];
    assert.match(inspector.reviewReworkStep, /FAIL/);
    assert.match(canvas.reviewRetry(8), /8/);
    assert.match(inspector.reviewRetryOff, /^1 /);
    assert.match(canvas.reviewArrow('reviewer', 'source'), /FAIL.*reviewer → source/);
    assert.notEqual(inspector.reviewRetryAttempts, inspector.visits);
    assert.match(formatWorkflowIssue(issue, review, locale), /Сверка изменений/);
  }
});

test('workflow browser opt-in and waiting state have localized descriptions', () => {
  const issue: WorkflowIssue = { code: 'invalid_workflow_browser', nodeId: 'check-1' };
  for (const locale of ['ru', 'en'] as const) {
    const { inspector } = workflowEditorMessages[locale];
    const { step, status } = workflowRunMessages[locale];
    assert.equal(formatWorkflowIssue(issue, graph, locale), inspector.browserParallel);
    assert.notEqual(step.waitingForBrowser, status.queued);
    assert.notEqual(inspector.browserHint, inspector.browserAgentRequired);
  }
});
