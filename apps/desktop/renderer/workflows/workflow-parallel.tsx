import { Button } from '@mantine/core'
import type { Project } from '../../../../packages/contracts'
import { isProjectWorktreeBaseOid, type ProjectWorktree, type ProjectWorktreeList } from '../../../../packages/contracts/project-worktree'
import type { WorkflowRun } from '../../../../packages/contracts/workflow-run'
import { useInterfaceLocale } from '../locale-provider'
import { workflowRunMessages } from './workflow-run-messages'

type ReadyWorktree = Extract<ProjectWorktree, { status: 'ready' }>

export function eligibleParallelWorktrees(list: ProjectWorktreeList | undefined, sourceProjectId: string): ReadyWorktree[] {
  if (!list || list.kind !== 'project_worktree_list' || list.projectId !== sourceProjectId) return []
  const ready = list.worktrees.filter((item): item is ReadyWorktree =>
    item.status === 'ready' && item.sourceProjectId === sourceProjectId && item.projectId !== sourceProjectId &&
    isProjectWorktreeBaseOid(item.baseOid))
  return ready.filter(first => ready.some(second => first.projectId !== second.projectId && first.baseOid === second.baseOid))
}

export function WorkflowParallelProgress({ run, projects, onOpenChat }: {
  run: WorkflowRun
  projects: readonly Project[]
  onOpenChat(projectId: string, conversationId: string, turnId?: string): void
}) {
  const { locale } = useInterfaceLocale()
  const { parallel: text, status } = workflowRunMessages[locale]
  const parallel = run.parallel
  if (!parallel) return null
  const idleLane = parallel.status === 'pending' || parallel.status === 'running' ? text.pending : text.notStarted
  return <section className="workflow-parallel" aria-label={text.title}>
    <h3>{text.title}</h3>
    <p role="status">{parallel.status === 'pending' ? text.pending : status[parallel.status]}</p>
    <p>{text.base} <code>{parallel.baseOid}</code></p>
    <ol className="workflow-parallel-lanes">
      {parallel.lanes.map((lane, index) => {
        const step = run.activations.find(activation => activation.id === lane.activationId)
        const project = projects.find(item => item.id === lane.projectId)
        const conversationId = step?.conversationId
        return <li key={lane.nodeId}>
          <strong>{text.lane(index + 1)}{step?.label && <> · <bdi>{step.label}</bdi></>}</strong>
          <span><bdi>{project?.title ?? text.projectLabel(lane.projectId)}</bdi></span>
          <span>{step ? status[step.status] : idleLane}</span>
          {step && conversationId && <Button className="button button-small" variant="default"
            onClick={() => onOpenChat(lane.projectId, conversationId, step.turnId)}>{text.openChat(index + 1)}</Button>}
        </li>
      })}
    </ol>
  </section>
}
