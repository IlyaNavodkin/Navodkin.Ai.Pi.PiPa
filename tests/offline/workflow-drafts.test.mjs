import { test } from 'node:test'
import assert from 'node:assert/strict'
import { draftDifferences, readWorkflowWorkspace, syncWorkflowDrafts } from '../../apps/desktop/renderer/workflows/workflow-drafts.ts'
import { newWorkflow } from '../../apps/desktop/renderer/workflows/workflow-model.ts'

function profile() {
  const values = new Map()
  return {
    get length() { return values.size },
    key: index => [...values.keys()][index] ?? null,
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  }
}

const empty = { working: {} }
const author = { graph: newWorkflow('Автор').draft, baseVersion: 4 }
const editor = { graph: newWorkflow('Редактор').draft, baseVersion: 8 }

test('conflict comparison recognizes edits and ignores serialization order', () => {
  const local = structuredClone(author.graph)
  local.nodes[0] = Object.fromEntries(Object.entries(local.nodes[0]).reverse())
  local.nodes[1].detail = 'Updated detail'
  local.edges.length = 0
  assert.deepEqual(draftDifferences(author.graph, local), { steps: [local.nodes[1].label], links: 1 })
})

test('R13.4 profile drafts retain selected graph and original versions across a reload', () => {
  const storage = profile()
  const changed = { selectedId: 'editor', working: { author, editor } }
  assert.equal(syncWorkflowDrafts(storage, empty, changed), true)
  const restored = readWorkflowWorkspace(storage)
  assert.equal(restored.selectedId, 'editor')
  assert.deepEqual(restored.working.author, { ...author, restored: true })
  assert.deepEqual(restored.working.editor, { ...editor, restored: true })
  assert.deepEqual(readWorkflowWorkspace(profile()).working, {})
  const saved = { selectedId: 'editor', working: { author: restored.working.author } }
  assert.equal(syncWorkflowDrafts(storage, restored, saved), true)
  const remaining = readWorkflowWorkspace(storage)
  assert.equal(remaining.selectedId, 'author')
  assert.equal(remaining.working.editor, undefined)
  assert.deepEqual(remaining.working.author, restored.working.author)
  assert.equal(syncWorkflowDrafts(storage, saved, empty), true)
  assert.equal(storage.length, 0)
})

test('R13.4 malformed rows cannot replace valid drafts, and incomplete but editable graphs survive', () => {
  const storage = profile()
  storage.setItem('pipa.workflow.draft.v1.broken', '{')
  storage.setItem('pipa.workflow.draft.v1.wrong', JSON.stringify({ ...editor, baseVersion: 0 }))
  storage.setItem('pipa.workflow.draft.v1.invalid', JSON.stringify({ graph:{nodes:[]}, baseVersion:2 }))
  storage.setItem('pipa.workflow.draft.v1.__proto__', JSON.stringify(editor))
  storage.setItem('pipa.workflow.selected.v1', 'broken')
  storage.setItem('unrelated', 'leave intact')
  const working = { graph: { ...author.graph, name: '', edges: [] }, baseVersion: 5 }
  storage.setItem('pipa.workflow.draft.v1.valid', JSON.stringify(working))
  const restored = readWorkflowWorkspace(storage)
  assert.equal(restored.restoreError, true)
  assert.equal(restored.selectedId, 'valid')
  assert.deepEqual(restored.working, { valid:{ ...working, restored:true } })
  assert.equal(storage.getItem('unrelated'), 'leave intact')
})

test('R13.4 a quota error leaves the previous valid copy and reports failure until persistence succeeds', () => {
  const storage = profile()
  const pending = new Set()
  const current = { selectedId:'a', working:{ a: author } }
  const edited = { selectedId:'a', working:{ a: editor } }
  assert.equal(syncWorkflowDrafts(storage, empty, current, pending), true)
  const limited = { ...storage, setItem() { throw Error('quota') } }
  assert.equal(syncWorkflowDrafts(limited, current, edited, pending), false)
  assert.deepEqual(readWorkflowWorkspace(storage).working.a.graph, author.graph)
  assert.equal(syncWorkflowDrafts(storage, edited, edited, pending), true)
  assert.deepEqual(readWorkflowWorkspace(storage).working.a.graph, editor.graph)
  assert.equal(pending.size, 0)
})
