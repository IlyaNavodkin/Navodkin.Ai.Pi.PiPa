import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { WorkflowAttempt } from '../../packages/contracts/workflow-run'
import { workflowMetrics } from '../../apps/desktop/renderer/workflows/workflow-metrics'

const first: WorkflowAttempt = { turnId: 't1', conversationId: 'one', number: 1, status: 'failed',
  startedAtMs: 100, finishedAtMs: 300, usage: { input: 20, output: 4, cacheRead: 10, cacheWrite: 5 } }

test('workflow metrics add parallel time and count cumulative token reports only once per attempt', () => {
  const running: WorkflowAttempt = { ...first, turnId: 't2', number: 2, status: 'running',
    startedAtMs: 200, finishedAtMs: undefined, usage: { input: 3, output: 2, cacheRead: 5, cacheWrite: 0 } }
  assert.deepEqual(workflowMetrics([first, running], 600), {
    elapsed: 600, timed: 2, measured: 2, count: 2, total: 49, live: true,
    tokens: { input: 23, output: 6, cacheRead: 15, cacheWrite: 5 }
  })
})

test('old, interrupted and invalid timings never run on or report missing measurements as zero', () => {
  for (const attempt of [{ ...first, startedAtMs: undefined }, { ...first, finishedAtMs: 50 },
    { ...first, status: 'interrupted' as const, finishedAtMs: undefined }]) {
    const metrics = workflowMetrics([{ ...attempt, usage: undefined }], 10000)
    assert.equal(metrics.elapsed, undefined)
    assert.equal(metrics.total, undefined)
    assert.equal(metrics.live, false)
  }
  assert.equal(workflowMetrics([{ ...first, finishedAtMs: 100 }], 10000).elapsed, 0)
})
