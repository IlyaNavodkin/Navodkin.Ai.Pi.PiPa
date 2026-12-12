import { Button, NativeSelect } from '@mantine/core'
import type { Project } from '../../../../packages/contracts'
import { isProjectWorktreeBaseOid, type ProjectWorktree, type ProjectWorktreeList } from '../../../../packages/contracts/project-worktree'
import type { WorkflowNode } from '../../../../packages/contracts/workflow'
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

interface PickerProps {
  agents: readonly [WorkflowNode, WorkflowNode]
  projects: readonly Project[]
  choices: readonly ReadyWorktree[]
  secondChoices: readonly ReadyWorktree[]
  selection: readonly [ReadyWorktree | undefined, ReadyWorktree | undefined]
  loading: boolean
  unavailable: boolean
  disabled: boolean
  onSelectFirst(id: string): void
  onSelectSecond(id: string): void
  onRefresh(): void
}

export function WorkflowWorktreePicker(props: PickerProps) {
  const { locale } = useInterfaceLocale()
  const text = workflowRunMessages[locale].parallel
  const names = new Map(props.projects.map(project => [project.id, project.title]))
  function options(choices: readonly ReadyWorktree[]) {
    return [{ value: '', label: text.choose }, ...choices.map(worktree => ({
      value: worktree.projectId, label: names.get(worktree.projectId) ?? text.worktreeLabel(worktree.worktreeId),
    }))]
  }
  const [first, second] = props.selection
  const disabled = props.disabled || props.loading || props.unavailable
  return <section className="workflow-parallel" aria-label={text.title}>
    <h3>{text.title}</h3>
    <p>{text.references}</p>
    {props.loading && <p role="status">{text.loading}</p>}
    {props.unavailable && <p role="alert">{text.unavailable}</p>}
    {!props.loading && !props.unavailable && props.choices.length === 0 && <p>{text.empty}</p>}
    <NativeSelect label={text.worktree(1)} description={props.agents[0].label} value={first?.projectId ?? ''}
      disabled={disabled || props.choices.length === 0} data={options(props.choices)}
      onChange={event => props.onSelectFirst(event.currentTarget.value)} />
    <NativeSelect label={text.worktree(2)} description={props.agents[1].label} value={second?.projectId ?? ''}
      disabled={disabled || !first} data={options(props.secondChoices)}
      onChange={event => props.onSelectSecond(event.currentTarget.value)} />
    {first && <p>{text.base} <code>{first.baseOid}</code></p>}
    <Button className="button button-small button-quiet" type="button" variant="default" disabled={props.disabled || props.loading}
      onClick={props.onRefresh}>{text.refresh}</Button>
  </section>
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
