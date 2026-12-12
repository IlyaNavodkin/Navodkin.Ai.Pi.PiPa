import assert from 'node:assert/strict'
import test from 'node:test'
import type { ProjectWorktree, ProjectWorktreeList } from '../../packages/contracts/project-worktree'
import { eligibleParallelWorktrees } from '../../apps/desktop/renderer/workflows/workflow-parallel'
import { formatWorkflowIssue, workflowEditorMessages } from '../../apps/desktop/renderer/workflows/workflow-editor-messages'
import { workflowRunMessages } from '../../apps/desktop/renderer/workflows/workflow-run-messages'

const source = 'source-project'
const base = 'a'.repeat(40)
const earlierBase = 'b'.repeat(40)
const createdAt = '2026-01-01T00:00:00Z'

function ready(projectId: string, baseOid = base, sourceProjectId = source): Extract<ProjectWorktree, { status: 'ready' }> {
  return { status: 'ready', projectId, sourceProjectId, worktreeId: `worktree-${projectId}`, createdAt, updatedAt: createdAt, baseOid }
}

test('parallel worktree choices require two distinct ready projects on the same base of the active source', () => {
  const first = ready('first')
  const second = ready('second')
  const list: ProjectWorktreeList = {
    kind: 'project_worktree_list', projectId: source,
    worktrees: [
      first, second, ready('earlier-commit', earlierBase), ready('foreign-project', base, 'other-source'),
      ready(source), ready('invalid-base', 'short'),
      { status: 'unknown', sourceProjectId: source, worktreeId: 'indeterminate', baseOid: earlierBase, createdAt, updatedAt: createdAt },
    ],
  }
  assert.deepEqual(eligibleParallelWorktrees(list, source), [first, second])
  assert.deepEqual(eligibleParallelWorktrees(list, 'other-source'), [])
  assert.deepEqual(eligibleParallelWorktrees({ ...list, worktrees: [first, first] }, source), [])
  assert.deepEqual(eligibleParallelWorktrees(undefined, source), [])
})

test('parallel editor and run controls distinguish both branches in both interface languages', () => {
  for (const locale of ['ru', 'en'] as const) {
    const { kinds, branches } = workflowEditorMessages[locale]
    const { parallel } = workflowRunMessages[locale]
    assert.notEqual(kinds.fanout, kinds.join)
    assert.notEqual(branches.lane_1, branches.lane_2)
    assert.notEqual(parallel.worktree(1), parallel.worktree(2))
    assert.notEqual(parallel.openChat(1), parallel.openChat(2))
    assert.ok(formatWorkflowIssue({ code: 'invalid_parallel_block' }, { name: '', nodes: [], edges: [] }, locale))
  }
})
