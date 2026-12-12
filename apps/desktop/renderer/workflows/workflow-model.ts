import {
  WORKFLOW_OUTPUTS, validateWorkflowGraph,
  type Branch, type NodeKind, type WorkflowEdge, type WorkflowGraph, type WorkflowNode,
} from '../../../../packages/contracts/workflow'
import { BROWSER_TOOL_CAPABILITY, type AgentSettings } from '../../../../packages/contracts'
import { incompatibleWorkflowTools } from '../../../../packages/contracts/workflow-tools'
import { workflowEditorMessages, type EditorIssue } from './workflow-editor-messages'

export type { Branch, NodeKind, WorkflowEdge, WorkflowGraph, WorkflowNode }
export const kindLabels = workflowEditorMessages.ru.kinds

export const outputs = WORKFLOW_OUTPUTS

export interface AgentRevision {
  id: string
  name: string
  number: number
  settings?: Pick<AgentSettings, 'piTools'> & Partial<Pick<AgentSettings, 'mcpTools'>>
}

export interface MockWorkflow {
  id: string
  draft: WorkflowGraph
  revisions: Array<{ number: number; graph: WorkflowGraph }>
}

function node(id: string, kind: NodeKind, x: number, y: number, label = kindLabels[kind], detail = ''): WorkflowNode {
  return { id, kind, position: { x, y }, label, detail }
}

export function newWorkflow(name: string): MockWorkflow {
  const start = node('start', 'start', 0, 0)
  const end = node('end', 'end', 280, 0)
  return {
    id: crypto.randomUUID(),
    draft: { name, nodes: [start, end], edges: [{ id: 'initial', source: start.id, target: end.id, branch: 'next' }] },
    revisions: [],
  }
}

export function createExampleWorkflows(revisions: readonly AgentRevision[] = []): MockWorkflow[] {
  const revision = revisions[0]
  const agent = revision ? {
    ...node('review', 'agent', 192, 116, 'Ревью изменений', 'Проверь diff и отметь, требуется ли доработка.'),
    agentRevisionId: revision.id,
    resultFormat: 'verdict' as const,
  } : null
  const first: WorkflowGraph = {
    name: 'Проверка изменений',
    nodes: [
      node('start', 'start', 0, 116, 'Начать проверку'),
      ...(agent ? [agent] : []),
      { ...node('decision', 'condition', agent ? 392 : 204, 116, 'Можно принять?', 'Изменения готовы к принятию.'),
        predicate: { source: { type: 'run_input' }, operator: 'contains', value: 'готово' } },
      node('accepted', 'end', agent ? 608 : 425, 32, 'Принято'),
      node('returned', 'end', agent ? 608 : 425, 204, 'На доработку'),
    ],
    edges: [
      { id: 'start-next', source: 'start', target: agent ? 'review' : 'decision', branch: 'next' },
      ...(agent ? [{ id: 'review-next', source: 'review', target: 'decision', branch: 'next' as const }] : []),
      { id: 'decision-yes', source: 'decision', target: 'accepted', branch: 'yes' },
      { id: 'decision-no', source: 'decision', target: 'returned', branch: 'no' },
    ],
  }
  const second: WorkflowGraph = {
    name: 'Ручное подтверждение',
    nodes: [
      node('start', 'start', 0, 96),
      node('approval', 'approval', 234, 96, 'Проверка человеком', 'Подтвердите результат проверки.'),
      node('approved', 'end', 480, 12, 'Утверждено'),
      node('rejected', 'end', 480, 184, 'Отклонено'),
    ],
    edges: [
      { id: 'ask', source: 'start', target: 'approval', branch: 'next' },
      { id: 'approval-approve', source: 'approval', target: 'approved', branch: 'approve' },
      { id: 'approval-reject', source: 'approval', target: 'rejected', branch: 'reject' },
    ],
  }
  return [
    { id: 'review-changes', draft: first, revisions: [{ number: 1, graph: structuredClone(first) }] },
    { id: 'manual-approval', draft: second, revisions: [] },
  ]
}

export function connectError(graph: WorkflowGraph, sourceId: string, targetId: string, branch: Branch): 'incompatible' | 'duplicate' | 'cycle' | null {
  const source = graph.nodes.find((entry) => entry.id === sourceId)
  const target = graph.nodes.find((entry) => entry.id === targetId)
  if (!source || !target || !outputs[source.kind].includes(branch) || target.kind === 'start') {
    return 'incompatible'
  }
  if (graph.edges.some((edge) => edge.source === sourceId && edge.branch === branch)) {
    return 'duplicate'
  }
  if (source.maxVisits === undefined && target.maxVisits === undefined) {
    const bounded = new Set(graph.nodes.filter(node => node.maxVisits !== undefined).map(node => node.id))
    const unbounded = graph.edges.filter(edge => !bounded.has(edge.source) && !bounded.has(edge.target))
    if (reachable(targetId, unbounded).has(sourceId)) return 'cycle'
  }
  return null
}

function reachable(start: string, edges: readonly WorkflowEdge[]): Set<string> {
  const visited = new Set([start])
  const pending = [start]
  while (pending.length) {
    const nodeId = pending.pop()
    for (const edge of edges) {
      if (edge.source !== nodeId || visited.has(edge.target)) continue
      visited.add(edge.target)
      pending.push(edge.target)
    }
  }
  return visited
}

// A linear plan follows the connections, even when the last step was created first.
// Branches are shown as assignments, without predicting a runtime decision.
export function plannedAgents(graph: WorkflowGraph) {
  const agents = graph.nodes.filter(n => n.kind === 'agent')
  if (graph.edges.some(edge => edge.branch !== 'next')) return agents
  const seen = new Set<string>()
  const ordered = []
  let step = graph.nodes.find(n => n.kind === 'start')
  while (step && !seen.has(step.id)) {
    seen.add(step.id)
    if (step.kind === 'agent') ordered.push(step)
    const target = graph.edges.find(edge => edge.source === step?.id)?.target
    step = graph.nodes.find(n => n.id === target)
  }
  return ordered.length === agents.length ? ordered : agents
}

export function workflowToolProblems(graph: WorkflowGraph, revisions: readonly AgentRevision[], locale: 'ru' | 'en') {
  const parallel = graph.nodes.some(n => n.kind === 'fanout' || n.kind === 'join')
  const byId = new Map(revisions.map(r => [r.id, r.settings]))
  const labels = workflowEditorMessages[locale].inspector
  const problems = new Map<string, string>()
  for (const node of graph.nodes) {
    const settings = node.agentRevisionId && byId.get(node.agentRevisionId)
    if (!settings) continue
    const blocked = incompatibleWorkflowTools(settings)
    if (parallel && settings.mcpTools?.length) blocked.push('MCP')
    if (node.browser && !settings.piTools.includes(BROWSER_TOOL_CAPABILITY)) problems.set(node.id, labels.browserAgentRequired)
    else if (blocked.length) problems.set(node.id, (locale === 'ru'
      ? 'Выберите ревизию без этих инструментов для запуска — '
      : 'Choose a revision without these tools to run — ') + blocked.join(', '))
  }
  return problems
}

export function validateWorkflow(graph: WorkflowGraph, revisions: readonly AgentRevision[], locale: 'ru' | 'en' = 'ru'): EditorIssue[] {
  const issues: EditorIssue[] = validateWorkflowGraph(graph, new Set(revisions.map(revision => revision.id)))
  for (const [nodeId, message] of workflowToolProblems(graph, revisions, locale)) {
    issues.push({ code: 'incompatible_agent_tools', nodeId, message })
  }
  return issues
}
