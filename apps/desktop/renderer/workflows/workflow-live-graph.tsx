import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { UnstyledButton } from '@mantine/core'
import type { WorkflowRun } from '../../../../packages/contracts/workflow-run'
import { useInterfaceLocale } from '../locale-provider'
import { Icon } from '../ui/lucide'
import { WorkflowCanvas, type CanvasInstance } from './workflow-canvas'
import { workflowEditorMessages } from './workflow-editor-messages'
import { liveSteps } from './workflow-live-state'
import type { AgentRevision, WorkflowGraph, WorkflowNode } from './workflow-model'
import { arrange } from './workflow-plan'
import { workflowRunMessages } from './workflow-run-messages'
import './workflow-live-graph.css'

interface Props {
  graph: WorkflowGraph
  run: WorkflowRun
  revisions: readonly AgentRevision[]
  onSelectStep(activationId: string): void
}

const noIssues = new Map<string, string>()
const ignore = () => {}

export function WorkflowLiveGraph({ graph, run, revisions, onSelectStep }: Props) {
  const { locale } = useInterfaceLocale()
  const ru = locale === 'ru'
  const title = ru ? 'Схема выполнения' : 'Execution graph'
  const { status, step: labels } = workflowRunMessages[locale]
  const { kinds, branches } = workflowEditorMessages[locale]
  const [expanded, setExpanded] = useState(true)
  const id = useId()
  const host = useRef<HTMLDivElement>(null)
  const canvas = useRef<CanvasInstance>(null)
  const steps = liveSteps(run)
  // Imported workflows can have all coordinates at the origin. Arrange the
  // read-only projection once, leaving the published layout untouched.
  const layout = useMemo(() => arrange(graph), [graph])
  const rows = new Set(layout.nodes.map(n => n.position.y)).size

  useEffect(() => {
    if (!expanded || !host.current) return
    const element = host.current
    let width = element.clientWidth
    let frame = 0
    const observer = new ResizeObserver(() => {
      if (width === element.clientWidth) return
      width = element.clientWidth
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => { void canvas.current?.fitView({ padding: 0.1, maxZoom: 1.15 }) })
    })
    observer.observe(element)
    return () => { observer.disconnect(); cancelAnimationFrame(frame); canvas.current = null }
  }, [expanded])

  function card(node: WorkflowNode, agent?: string) {
    const current = steps.get(node.id)
    const visit = current?.activation
    const state = current?.state ?? 'idle'
    const result = state === 'idle' ? (ru ? 'Не запускался' : 'Not started')
      : state === 'superseded' ? labels.superseded
      : state === 'waiting_browser' ? (ru ? 'Нужен браузер' : 'Needs browser')
      : state === 'next' ? (ru ? 'После паузы' : 'Next on resume')
      : status[state]
    const attempt = visit?.attempts?.at(-1)?.number ?? 0
    const notes = [
      visit?.visitNumber && visit.visitNumber > 1 ? labels.visit(visit.visitNumber) : undefined,
      attempt > 1 ? labels.attempt(attempt) : undefined,
    ].filter(Boolean).join(' · ')
    const outcome = visit?.branch ? result + ' · ' + branches[visit.branch] : result
    const description = [node.label, agent ?? kinds[node.kind], outcome, notes, visit?.error].filter(Boolean).join(' · ')
    return <UnstyledButton type="button" className="wf-live-node nodrag nopan"
      data-live-state={state} data-live-activation={visit?.id}
      disabled={!visit} aria-label={description} title={description}
      onFocus={event => {
        if (!event.currentTarget.matches(':focus-visible') || !host.current || !canvas.current) return
        const rect = event.currentTarget.getBoundingClientRect()
        const bounds = host.current.getBoundingClientRect()
        if (rect.left < bounds.left || rect.top < bounds.top || rect.right > bounds.right || rect.bottom > bounds.bottom) {
          const zoom = canvas.current.getZoom()
          void canvas.current.setCenter(node.position.x + rect.width / (2 * zoom), node.position.y + rect.height / (2 * zoom), { zoom })
        }
      }}
      onClick={() => { if (visit) onSelectStep(visit.id) }}>
      <span className="wf-live-caption">{agent ?? kinds[node.kind]}</span>
      {node.label}
      <span className="wf-live-status">{outcome}</span>
      {notes && <span className="wf-live-caption">{notes}</span>}
    </UnstyledButton>
  }

  return <section className="wf-live-graph" aria-label={title}>
    <UnstyledButton type="button" className="wf-live-toggle" aria-expanded={expanded} aria-controls={id}
      aria-label={title} onClick={() => setExpanded(value => !value)}>
      <Icon name={expanded ? 'chevron-down' : 'chevron-right'} size={15} />
      {title}
      {expanded && <small>{ru ? 'Выберите шаг, чтобы перейти к записи' : 'Select a step to jump to its entry'}</small>}
    </UnstyledButton>
    <div id={id} ref={host} hidden={!expanded} className="wf-canvas wf-live-canvas" data-rows={Math.min(rows, 3)}>
      {expanded && <WorkflowCanvas key={run.id} graph={layout} revisions={revisions} issues={noIssues} liveCard={card}
        readOnly selection={null} onReady={instance => { canvas.current = instance }}
        onSelect={ignore} onPositions={ignore} onConnect={ignore} onRetargetReview={ignore} />}
    </div>
  </section>
}
