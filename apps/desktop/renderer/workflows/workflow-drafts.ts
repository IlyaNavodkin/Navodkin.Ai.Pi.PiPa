import { useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { isWorkflowGraph, type WorkflowGraph } from '../../../../packages/contracts/workflow'

const prefix = 'pipa.workflow.draft.v1.'
const selection = 'pipa.workflow.selected.v1'

// Core serializes node fields in a fixed order that can differ from a local edit.
function comparable(value: unknown): string {
  return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)
}

export function draftDifferences(saved: WorkflowGraph, local: WorkflowGraph) {
  const savedSteps = new Map(saved.nodes.map(node => [node.id, node]))
  const localSteps = new Map(local.nodes.map(node => [node.id, node]))
  const steps = [...new Set([...savedSteps.keys(), ...localSteps.keys()])]
    .filter(id => comparable(savedSteps.get(id)) !== comparable(localSteps.get(id)))
    .map(id => localSteps.get(id)?.label || savedSteps.get(id)?.label || id)
  const savedEdges = new Map(saved.edges.map(edge => [edge.id, edge]))
  const localEdges = new Map(local.edges.map(edge => [edge.id, edge]))
  const links = [...new Set([...savedEdges.keys(), ...localEdges.keys()])]
    .filter(id => comparable(savedEdges.get(id)) !== comparable(localEdges.get(id))).length
  return { steps, links }
}

type LocalDraft = { graph: WorkflowGraph; baseVersion?: number; restored?: true }
export type WorkflowWorkspace = {
  selectedId?: string
  working: Record<string, LocalDraft>
  restoreError?: boolean
  storageError?: boolean
}

export function readWorkflowWorkspace(storage: Storage): WorkflowWorkspace {
  const working: WorkflowWorkspace['working'] = {}
  let restoreError = false
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i)
    if (!key?.startsWith(prefix)) continue
    const id = key.slice(prefix.length)
    try {
      const row = JSON.parse(storage.getItem(key) ?? 'null')
      if (!id.trim() || id.length > 128 || id in Object.prototype ||
        !Number.isSafeInteger(row?.baseVersion) || row.baseVersion < 1 || !isWorkflowGraph(row.graph)) {
        restoreError = true
        continue
      }
      working[id] = { graph: row.graph, baseVersion: row.baseVersion, restored: true }
    } catch { restoreError = true }
  }
  const selected = storage.getItem(selection)
  const selectedId = selected && Object.hasOwn(working, selected) ? selected : Object.keys(working)[0]
  return { selectedId, working, restoreError }
}

// Keep a separate key per workflow. Dragging a node never rewrites another draft.
// Only an acknowledged save, undo to the saved graph, or explicit discard removes a key.
export function syncWorkflowDrafts(storage: Storage, previous: WorkflowWorkspace, next: WorkflowWorkspace, pending = new Set<string>()): boolean {
  let ok = true
  const ids = new Set([...Object.keys(previous.working), ...Object.keys(next.working), ...pending])
  for (const id of ids) {
    const draft = next.working[id]
    if (draft === previous.working[id] && !pending.has(id)) continue
    try {
      if (!draft) storage.removeItem(prefix + id)
      else if (!draft.baseVersion || !isWorkflowGraph(draft.graph)) { pending.add(id); continue }
      else storage.setItem(prefix + id, JSON.stringify({ graph: draft.graph, baseVersion: draft.baseVersion }))
      pending.delete(id)
    } catch { pending.add(id) }
  }
  const selected = next.selectedId
  if (selected !== previous.selectedId || (selected && Boolean(previous.working[selected]) !== Boolean(next.working[selected]))) {
    try {
      if (next.selectedId && next.working[next.selectedId]) storage.setItem(selection, next.selectedId)
      else storage.removeItem(selection)
    } catch { ok = false }
  }
  return ok && pending.size === 0
}

export function useWorkflowWorkspace(): [WorkflowWorkspace, Dispatch<SetStateAction<WorkflowWorkspace>>] {
  const [workspace, update] = useState<WorkflowWorkspace>(() => {
    try { return readWorkflowWorkspace(localStorage) }
    catch { return { working: {}, restoreError: true } }
  })
  const previous = useRef(workspace)
  const pending = useRef(new Set<string>())
  const [failed, setFailed] = useState(false)
  useLayoutEffect(() => {
    if (previous.current === workspace) return
    try { setFailed(!syncWorkflowDrafts(localStorage, previous.current, workspace, pending.current)) }
    catch { setFailed(true) }
    previous.current = workspace
  }, [workspace])
  return [failed ? { ...workspace, storageError: true } : workspace, update]
}
