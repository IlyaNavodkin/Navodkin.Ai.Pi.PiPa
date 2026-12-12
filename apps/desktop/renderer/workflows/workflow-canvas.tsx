import { useEffect, useMemo, useState, type Dispatch, type SetStateAction } from 'react'
import {
  Background, BackgroundVariant, Controls, Handle, MarkerType, Position, ReactFlow, useUpdateNodeInternals,
  type BuiltInEdge, type Connection, type Edge, type Node, type NodeChange, type NodeProps, type ReactFlowInstance,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { workflowReviewSources } from '../../../../packages/contracts/workflow'
import { useInterfaceLocale } from '../locale-provider'
import { workflowEditorMessages } from './workflow-editor-messages'
import { connectError, outputs, type AgentRevision, type Branch, type WorkflowGraph, type WorkflowNode } from './workflow-model'

export type GraphSelection = { kind: 'node' | 'edge'; id: string } | null
type LiveCard = (step: WorkflowNode, agent?: string) => React.ReactNode
type CanvasNode = Node<{ step: WorkflowNode; agent?: string; issue?: string; showReviewTarget: boolean; reviewTargetCount: number; liveCard?: LiveCard }, 'step'>
export type CanvasInstance = ReactFlowInstance<CanvasNode, Edge>

import {Icon} from '../ui/lucide'
const glyphs={start:'play',agent:'agent',check:'check',condition:'controls',approval:'inbox',fanout:'flow',join:'flow',end:'square'} as const
const reviewOutput = 'review-output'
const reviewTarget = 'review-target'
const reviewTargetColumns = [52, 30, 74, 8, 105, 127]

function reviewTargetId(slot: number): string {
  return slot === 0 ? reviewTarget : `${reviewTarget}-${slot}`
}

export function NodeGlyph({ kind }: { kind: WorkflowNode['kind'] }) {
  return <span aria-hidden="true" className={`wf-node-glyph wf-node-glyph--${kind}`}><Icon name={glyphs[kind]} size={16}/></span>
}

function StepCard({ id, data, isConnectable }: NodeProps<CanvasNode>) {
  const { locale } = useInterfaceLocale()
  const labels = workflowEditorMessages[locale]
  const { step, showReviewTarget, reviewTargetCount } = data
  const branches = outputs[step.kind]
  const updateNodeInternals = useUpdateNodeInternals()
  useEffect(() => {
    if (step.kind === 'agent') updateNodeInternals(id)
  }, [id, step.kind, reviewTargetCount, updateNodeInternals])
  return (
    <div className={`wf-step wf-step--${step.kind}`}>
      {step.kind !== 'start' && <Handle id="in" type="target" position={Position.Left} title={labels.canvas.input} />}
      {data.liveCard ? data.liveCard(step, data.agent) : <>
        <NodeGlyph kind={step.kind} />
        <span className="wf-step-caption">
          <span className="wf-step-kind" title={data.agent}>{data.agent ?? labels.kinds[step.kind]}</span>
          <strong title={step.label}>{step.label || labels.unnamed}</strong>
          {data.issue && <span className="wf-step-issue" title={data.issue}>{locale === 'ru' ? 'Проверьте шаг' : 'Check step'}</span>}
          {step.reviewRetry && <span className="wf-step-kind">{labels.canvas.reviewRetry(step.reviewRetry.maxAttempts)}</span>}
        </span>
      </>}
      {branches.map((branch, index) => (
        <Handle
          key={branch}
          id={branch}
          type="source"
          position={Position.Right}
          title={labels.branches[branch]}
          className={`wf-port wf-port--${branches.length}-${index}`}
        />
      ))}
      {step.kind === 'agent' && <>
        <Handle id={reviewOutput} type="source" position={Position.Bottom} isConnectable={false}
          isConnectableStart={false} className={`wf-review-port wf-review-port--out${step.reviewRetry ? ' wf-review-port--visible' : ''}`} />
        {Array.from({ length: Math.max(2, reviewTargetCount) }, (_, slot) => {
          const visible = slot === 0 ? showReviewTarget : slot < reviewTargetCount
          return <Handle key={slot} id={reviewTargetId(slot)} type="target" position={Position.Bottom}
            isConnectable={isConnectable && visible} isConnectableStart={false}
            data-review-retry-target={slot === 0 ? '' : undefined}
            style={{ left: reviewTargetColumns[slot % reviewTargetColumns.length],
              bottom: -24 * Math.floor(slot / reviewTargetColumns.length) }}
            className={`wf-review-port${visible ? ' wf-review-port--visible' : ''}`} />
        })}
      </>}
    </div>
  )
}

const nodeTypes = { step: StepCard }

interface WorkflowCanvasProps {
  liveCard?: LiveCard
  revisions: readonly AgentRevision[]
  issues: ReadonlyMap<string, string>
  graph: WorkflowGraph
  readOnly?: boolean
  selection: GraphSelection
  onSelect: Dispatch<SetStateAction<GraphSelection>>
  onPositions: (positions: ReadonlyMap<string, WorkflowNode['position']>) => void
  onConnect: (source: string, target: string, branch: Branch) => void
  onRetargetReview: (reviewerId: string, targetId: string) => void
  onReady: (instance: CanvasInstance) => void
}

export function WorkflowCanvas({ graph, revisions, issues, readOnly, selection, onSelect, onPositions, onConnect, onRetargetReview, onReady, liveCard }: WorkflowCanvasProps) {
  const { locale } = useInterfaceLocale()
  const labels = workflowEditorMessages[locale]
  const [dimensions, setDimensions] = useState<Record<string, { width: number; height: number }>>({})
  const [reconnectingReviewer, setReconnectingReviewer] = useState<string>()
  const { reviewLinks, reviewTargetCounts } = useMemo(() => {
    const agents = new Map(graph.nodes.filter(node => node.kind === 'agent').map(node => [node.id, node]))
    const reviewTargetCounts = new Map<string, number>()
    const reviewLinks = graph.nodes.flatMap(reviewer => {
      const target = reviewer.reviewRetry && agents.get(reviewer.reviewRetry.reworkNodeId)
      if (!target) return []
      const slot = reviewTargetCounts.get(target.id) ?? 0
      reviewTargetCounts.set(target.id, slot + 1)
      return [{ reviewer, target, slot }]
    })
    return { reviewLinks, reviewTargetCounts }
  }, [graph.nodes])
  const nodes = useMemo(() => {
    const targets = new Set(reviewTargetCounts.keys())
    if (reconnectingReviewer) {
      for (const candidate of workflowReviewSources(graph, reconnectingReviewer)) targets.add(candidate.id)
    }
    const agents = new Map(revisions.map(r => [r.id, `${r.name} · v${r.number}`]))
    return graph.nodes.map((step): CanvasNode => ({
      id: step.id,
      type: 'step',
      data: { step, liveCard, agent: agents.get(step.agentRevisionId ?? ''), issue: issues.get(step.id),
        showReviewTarget: targets.has(step.id), reviewTargetCount: reviewTargetCounts.get(step.id) ?? 0 },
      position: step.position,
      measured: dimensions[step.id],
      selected: selection?.kind === 'node' && selection.id === step.id,
      ariaLabel: [labels.kinds[step.kind], step.label || labels.canvas.unnamed, agents.get(step.agentRevisionId ?? ''), issues.get(step.id)].filter(Boolean).join(' '),
    }))
  }, [graph, revisions, issues, selection, dimensions, labels, reconnectingReviewer, reviewTargetCounts, liveCard])
  const edges = useMemo(() => {
    const connections = graph.edges.map((edge): Edge => ({
      id: edge.id,
      source: edge.source,
      sourceHandle: edge.branch,
      target: edge.target,
      targetHandle: 'in',
      type: 'smoothstep',
      markerEnd: { type: MarkerType.ArrowClosed, width: 15, height: 15, color: 'var(--wf-connection)' },
      label: edge.branch === 'next' ? undefined : labels.branches[edge.branch],
      ariaLabel: `${labels.branches[edge.branch]} — ${graph.nodes.find((node) => node.id === edge.source)?.label} → ${graph.nodes.find((node) => node.id === edge.target)?.label}`,
      selected: selection?.kind === 'edge' && selection.id === edge.id,
    }))
    const ids = new Set(connections.map(edge => edge.id))
    for (const { reviewer, target, slot } of reviewLinks) {
      let id = `review:${reviewer.id}`
      while (ids.has(id)) id = `review:${id}`
      ids.add(id)
      const edge: BuiltInEdge = {
        id,
        source: reviewer.id,
        sourceHandle: reviewOutput,
        target: target.id,
        targetHandle: reviewTargetId(slot),
        type: 'smoothstep',
        pathOptions: { offset: 20 + 16 * slot },
        className: 'wf-review-arrow',
        markerEnd: { type: MarkerType.ArrowClosed, width: 15, height: 15, color: 'var(--wf-review-link)' },
        reconnectable: readOnly ? false : 'target',
        selectable: false,
        focusable: false,
        ariaLabel: labels.canvas.reviewArrow(reviewer.label || labels.unnamed, target.label || labels.unnamed),
      }
      connections.push(edge)
    }
    return connections
  }, [graph, readOnly, selection, labels, reviewLinks])

  function changeNodes(changes: NodeChange<CanvasNode>[]) {
    const positions = new Map<string, WorkflowNode['position']>()
    const newSizes: typeof dimensions = {}
    let selectedId: string | undefined
    const deselected = new Set<string>()
    for (const change of changes) {
      if (change.type === 'dimensions' && change.dimensions) newSizes[change.id] = change.dimensions
      if (change.type === 'position' && change.position) positions.set(change.id, change.position)
      if (change.type === 'select') {
        if (change.selected) selectedId = change.id
        else deselected.add(change.id)
      }
    }
    if (selectedId) onSelect({ kind: 'node', id: selectedId })
    else if (deselected.size) onSelect((current) => current?.kind === 'node' && deselected.has(current.id) ? null : current)
    if (Object.keys(newSizes).length) setDimensions((previous) => ({ ...previous, ...newSizes }))
    if (!readOnly && positions.size) onPositions(positions)
  }

  function selectedBranch(connection: { source: string; sourceHandle?: string | null }): Branch | undefined {
    const source = graph.nodes.find((step) => step.id === connection.source)
    return source && outputs[source.kind].find((branch) => branch === connection.sourceHandle)
  }

  function isReviewRetarget(connection: Connection | Edge): boolean {
    return !readOnly && connection.sourceHandle === reviewOutput &&
      (connection.targetHandle === reviewTarget || connection.targetHandle?.startsWith(`${reviewTarget}-`) === true) &&
      workflowReviewSources(graph, connection.source).some(node => node.id === connection.target)
  }

  return (
    <ReactFlow<CanvasNode, Edge>
      aria-label={labels.canvas.region}
      ariaLabelConfig={readOnly ? { ...labels.canvas.aria, 'node.a11yDescription.default': labels.canvas.readOnlyNode } : labels.canvas.aria}
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      nodesFocusable={!liveCard}
      edgesFocusable={!liveCard}
      elementsSelectable={!liveCard}
      panActivationKeyCode={liveCard ? null : 'Space'}
      preventScrolling={!liveCard}
      zoomOnScroll={!liveCard}
      nodesDraggable={!readOnly}
      nodesConnectable={!readOnly}
      edgesReconnectable={false}
      reconnectRadius={7}
      onInit={onReady}
      onNodesChange={changeNodes}
      onEdgesChange={(changes) => {
        const selected = changes.findLast((change) => change.type === 'select' && change.selected)
        if (selected?.type === 'select') onSelect({ kind: 'edge', id: selected.id })
        else onSelect((current) => current?.kind === 'edge' && changes.some((change) => change.type === 'select' && change.id === current.id) ? null : current)
      }}
      onNodeClick={(_event, node) => onSelect({ kind: 'node', id: node.id })}
      onEdgeClick={(_event, edge) => onSelect(edge.sourceHandle === reviewOutput
        ? { kind: 'node', id: edge.source } : { kind: 'edge', id: edge.id })}
      onPaneClick={() => onSelect(null)}
      onConnect={(connection) => {
        const branch = selectedBranch(connection)
        if (branch && connection.targetHandle === 'in') onConnect(connection.source, connection.target, branch)
      }}
      onReconnectStart={(_event, edge) => {
        if (edge.sourceHandle === reviewOutput) setReconnectingReviewer(edge.source)
      }}
      onReconnectEnd={() => setReconnectingReviewer(undefined)}
      onReconnect={(edge, connection) => {
        if (edge.sourceHandle === reviewOutput && edge.source === connection.source &&
            edge.target !== connection.target && isReviewRetarget(connection)) {
          onRetargetReview(connection.source, connection.target)
        }
      }}
      isValidConnection={(connection) => {
        if (connection.sourceHandle === reviewOutput) return isReviewRetarget(connection)
        const branch = selectedBranch(connection)
        return connection.targetHandle === 'in' && branch !== undefined &&
          connectError(graph, connection.source, connection.target, branch) === null
      }}
      fitView
      fitViewOptions={{ padding: 0.1, maxZoom: 1.15 }}
      minZoom={0.25}
      maxZoom={2}
      snapToGrid
      snapGrid={[12, 12]}
      deleteKeyCode={null}
      multiSelectionKeyCode={null}
      proOptions={{ hideAttribution: true }}
    >
      <Background variant={BackgroundVariant.Dots} gap={18} size={1} className="wf-dot-grid" />
      <Controls position="bottom-left" orientation={liveCard ? 'horizontal' : 'vertical'} showInteractive={false} />
    </ReactFlow>
  )
}
