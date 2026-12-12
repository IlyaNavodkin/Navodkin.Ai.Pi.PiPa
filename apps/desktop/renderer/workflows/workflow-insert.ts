import { WORKFLOW_OUTPUTS, workflowReviewPath } from '../../../../packages/contracts/workflow'
import type { AgentRevision, WorkflowEdge, WorkflowGraph, WorkflowNode } from './workflow-model'

/** Split a real transition only. Parallel lanes and reviewer retry paths have fixed semantics. */
export function insertionEdge(graph: WorkflowGraph, selected?: WorkflowEdge) {
  const { nodes, edges } = graph
  const edge = selected ? edges.find(item => item.id === selected.id)
    : nodes.length === 2 && edges.length === 1 ? edges[0] : undefined
  if (!edge || nodes.length >= 64 || edges.length >= 192 || edge.source === edge.target) return
  const source = nodes.find(node => node.id === edge.source)
  const target = nodes.find(node => node.id === edge.target)
  if (!source || !target || target.kind === 'start' || !WORKFLOW_OUTPUTS[source.kind].includes(edge.branch)) return
  if (!selected && (source.kind !== 'start' || target.kind !== 'end')) return
  if (source.kind === 'fanout' || source.kind === 'join' || target.kind === 'join') return
  if (edges.some(other => other !== edge && other.source === edge.source && other.branch === edge.branch)) return
  for (const reviewer of nodes) {
    if (!reviewer.reviewRetry) continue
    const path = workflowReviewPath(graph, reviewer.id, reviewer.reviewRetry.reworkNodeId)
    if (path.some((step, index) => step.id === source.id && path[index + 1]?.id === target.id)) return
  }
  return { edge, source, target }
}

export function insertAgent(graph: WorkflowGraph, route: NonNullable<ReturnType<typeof insertionEdge>>,
  revision: AgentRevision, nodeId: string, edgeId: string): WorkflowGraph {
  const { edge, source, target } = route
  const from = source.position, to = target.position
  const width = to.x - from.x
  // Open a column for a left-to-right link without re-arranging the rest of the user's layout.
  const gap = edge.branch === 'next' ? 204 : 252
  const required = Math.max(0, 2 * gap - width)
  const shift = width >= 200 && graph.nodes.every(n => n.position.x <= 1_000_000 - required) ? required : 0
  const nodes = graph.nodes.map(n => shift && n.position.x >= to.x
    ? { ...n, position: { x: n.position.x + shift, y: n.position.y } } : n)
  const x = Math.round((from.x + to.x + shift) / 2)
  let y = Math.round((from.y + to.y) / 2)
  const step = y > 0 ? -132 : 132
  while (nodes.some(n => Math.abs(n.position.x - x) < 200 && Math.abs(n.position.y - y) < 108)) y += step
  const agent: WorkflowNode = {
    id: nodeId, kind: 'agent', agentRevisionId: revision.id,
    label: revision.name.trim().slice(0, 70).replace(/[\uD800-\uDBFF]$/u, ''),
    detail: '', position: { x, y },
    ...(source.kind === 'agent' ? { previousAgentOutput: true } : {}),
  }
  return {
    ...graph,
    nodes: [...nodes, agent],
    edges: [
      ...graph.edges.map(e => e.id === edge.id ? { ...e, target: nodeId } : e),
      { id: edgeId, source: nodeId, target: target.id, branch: 'next' },
    ],
  }
}
