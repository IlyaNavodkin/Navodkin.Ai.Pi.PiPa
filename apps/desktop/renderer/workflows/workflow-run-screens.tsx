import { Disclosure } from '../ui/surfaces'
import {Icon} from '../ui/lucide'
import {StatusBadge} from '../ui/status-badge'
import {runExecution} from '../ui/workbench-state'
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { Button, Textarea } from '@mantine/core'
import type { AgentDefinition, DesktopRequest, Project } from '../../../../packages/contracts'
import { Dialog, DialogActions, DialogSelect } from '../ui/dialog'
import { type WorkflowDefinition, type WorkflowRevision } from '../../../../packages/contracts/workflow'
import { MAX_WORKFLOW_REWORK_FEEDBACK_LENGTH, MAX_WORKFLOW_INPUT_LENGTH, type WorkflowActivation, type WorkflowAttempt, type WorkflowApproval, type WorkflowCheckExecution,
  type WorkflowCheckOutput, type WorkflowCheckPreview, type WorkflowRun,
  type WorkflowRunControlAction, type WorkflowRunStatus, type WorkflowRunSummary } from '../../../../packages/contracts/workflow-run'
import { useInterfaceLocale } from '../locale-provider'
import { workflowEditorMessages } from './workflow-editor-messages'
import { plannedAgents, workflowToolProblems, type AgentRevision } from './workflow-model'
import { workflowDateLocale, workflowRunMessages } from './workflow-run-messages'
import { WorkflowInspection, WorkflowMetrics } from './workflow-inspection'
import { WorkflowLiveGraph } from './workflow-live-graph'
import { workflowProjectTools } from '../../../../packages/contracts/workflow-tools'
import { WorkflowRights } from './workflow-rights'
import { WorkflowRunExport } from './workflow-run-export'
import { WorkflowDiscussion } from './workflow-discussion'
import { WorkflowArtifacts } from './workflow-artifacts'
import { WorkflowRework } from './workflow-rework'
import { WorkflowPartialAcceptance, WorkflowResultRecovery, WorkflowStepOutput } from './workflow-result-recovery'
import { RecoveryInbox } from './recovery-inbox'
import { HumanQuestionsPane } from './human-questions'
import { WorkflowParallelProgress } from './workflow-parallel'
import './workflows.css'
import './workflow-runs.css'

const terminalStates = new Set<WorkflowRunStatus>(['succeeded', 'failed', 'cancelled', 'interrupted', 'accepted_partial'])
type StartRequest = Extract<DesktopRequest, { type: 'workflow.run.start' }>

function displayError(error: unknown): string | undefined {
  return error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : undefined
}

async function request<T>(command: DesktopRequest): Promise<T> {
  return await window.piPa.request(command) as T
}

function useWorkflowQuery<T>(command: DesktopRequest | undefined, revision: number, polling: boolean) {
  const { locale } = useInterfaceLocale()
  const [result, setResult] = useState<{ command: DesktopRequest; value?: T; failure?: { message?: string } }>()
  useEffect(() => {
    if (!command) return
    let active = true
    let pending = false
    async function read(query: DesktopRequest) {
      if (pending) return
      pending = true
      try {
        const value = await request<T>(query)
        if (active) setResult({ command: query, value })
      } catch (error) {
        if (active) setResult(previous => ({ command: query, value: previous?.command === query ? previous.value : undefined,
          failure: { message: displayError(error) } }))
      } finally { pending = false }
    }
    void read(command)
    const refreshVisible=()=>{if(document.visibilityState==='visible')void read(command)}
    const timer=polling?setInterval(refreshVisible,command.type==='workflow.run.list'?2000:1000):undefined
    if(polling)document.addEventListener('visibilitychange',refreshVisible)
    return ()=>{active=false;clearInterval(timer);document.removeEventListener('visibilitychange',refreshVisible)}
  }, [command, revision, polling])
  const current = result?.command === command ? result : undefined
  const error = current?.failure && (current.failure.message ?? workflowRunMessages[locale].commandError)
  return { value: current?.value, error, loading: Boolean(command && !current) }
}

function agentAssignments(revision: WorkflowRevision | undefined, agents: readonly AgentRevision[]) {
  const names = new Map(agents.map(agent => [agent.id, `${agent.name} · v${agent.number}`]))
  return new Map(revision?.graph.nodes.flatMap(node => node.kind === 'agent' && node.agentRevisionId
    ? [[node.id, names.get(node.agentRevisionId) ?? '#' + node.agentRevisionId.slice(0, 8)] as const] : []))
}

export function StartWorkflow({ project, revisions, pinnedRevisionId, initialInput, unpublished, onClose, onStarted }: {
  revisions: readonly AgentRevision[]; pinnedRevisionId?: string; initialInput?:string; unpublished?: boolean
  project: Project; onClose(): void; onStarted(run: WorkflowRun): void
}) {
  const { locale } = useInterfaceLocale()
  const { start: labels, cancel, commandError } = workflowRunMessages[locale]
  const [revisionId, setRevisionId] = useState(pinnedRevisionId ?? '')
  const [input, setInput] = useState(initialInput??'')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [preview, setPreview] = useState<WorkflowCheckPreview>()
  const pending = useRef(false)
  const outgoing = useRef<Omit<StartRequest, 'type' | 'projectId'> | undefined>(undefined)
  const listCommand = useMemo((): DesktopRequest => ({ type: 'workflow.list' }), [])
  const library = useWorkflowQuery<{ workflows: WorkflowDefinition[] }>(listCommand, 0, false)
  const options = library.value?.workflows.flatMap(workflow => workflow.revisions.toReversed()) ?? []
  const suggested = library.value?.workflows.find(item => item.id === 'example-' + project.id)?.revisions.at(-1)
  useEffect(() => {
    if (!pinnedRevisionId && suggested) setRevisionId(current => current || suggested.id)
  }, [pinnedRevisionId, suggested])
  const revisionCommand = useMemo((): DesktopRequest | undefined =>
    revisionId ? { type: 'workflow.revision.get', revisionId } : undefined, [revisionId])
  const revision = useWorkflowQuery<WorkflowRevision>(revisionCommand, 0, false)
  const graph = revision.value?.id === revisionId ? revision.value.graph : undefined
  const missingRights = graph?.nodes.some(node => node.kind === 'agent' &&
    !revisions.some(item => item.id === node.agentRevisionId && item.settings))
  const catalogCommand = useMemo((): DesktopRequest | undefined => missingRights ? {type:'agent.list'} : undefined, [missingRights])
  const catalog = useWorkflowQuery<{ agents: AgentDefinition[] }>(catalogCommand, 0, false)
  const availableAgents = catalog.value?.agents.flatMap(agent => agent.revisions) ?? revisions
  const rightsReady = !missingRights || graph?.nodes.every(node => node.kind !== 'agent' ||
    availableAgents.some(item => item.id === node.agentRevisionId && item.settings))
  const noAgentFileTools = rightsReady && graph?.nodes.some(node => node.kind === 'agent') &&
    graph.nodes.every(node => {
      if (node.kind !== 'agent') return true
      const settings = availableAgents.find(item => item.id === node.agentRevisionId)?.settings
      return settings && !workflowProjectTools(settings).length
    })
  const assignments = agentAssignments(revision.value, availableAgents)
  const toolProblems = graph && workflowToolProblems(graph, availableAgents, locale)
  const ru = locale === 'ru'
  const canRun = graph !== undefined && rightsReady && !toolProblems?.size && options.some(option => option.id === revisionId)

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending.current || !canRun) return
    pending.current = true
    setBusy(true)
    setError(undefined)
    try {
      if (!preview) {
        const prepared = await request<WorkflowCheckPreview>({ type: 'workflow.run.prepareChecks', projectId: project.id, revisionId })
        if (prepared.kind !== 'workflow_check_preview' || prepared.projectId !== project.id || prepared.revisionId !== revisionId) {
          throw new Error(labels.mismatch)
        }
        if (prepared.checks.length) {
          if (!prepared.checkApprovalId) throw new Error(labels.unavailable)
          setPreview(prepared)
          return
        }
      }
      const checkApprovalId = preview?.checkApprovalId
      const previous = outgoing.current
      const changed = !previous || previous.revisionId !== revisionId || previous.input !== input || previous.checkApprovalId !== checkApprovalId
      const command = changed ? { revisionId, input, requestId: crypto.randomUUID(),
        ...(checkApprovalId ? { checkApprovalId } : {}) } : previous
      outgoing.current = command
      onStarted(await request<WorkflowRun>({ type: 'workflow.run.start', projectId: project.id, ...command }))
    }
    catch (failure) { setError(displayError(failure) ?? commandError) }
    finally { pending.current = false; setBusy(false) }
  }

  return <Dialog opened title={labels.title} icon="play" wide busy={busy} onClose={onClose}>
    <form className="workflow-run-form" onSubmit={event => { void submit(event) }}>
      <div className="pp-dialog-context"><Icon name="folder" size={15} />{labels.project} <bdi title={project.title}>{project.title}</bdi></div>
      {library.loading && <p role="status">{labels.loading}</p>}
      {!library.loading && !library.error && !options.length && <p>{labels.empty}</p>}
      {(error ?? library.error) && <p role="alert" className="error-text">{error ?? library.error}</p>}
      <DialogSelect className={pinnedRevisionId ? 'wf-pinned-revision' : undefined} label={labels.revision} value={revisionId} onChange={value => {
        setRevisionId(value)
        setError(undefined)
      }} disabled={busy || Boolean(preview) || Boolean(pinnedRevisionId)}
        data={[{ value: '', label: labels.choose }, ...options.map(revision => ({ value: revision.id, label: `${revision.name} · v${revision.number}` }))]} />
      {revision.loading && <p role="status">{labels.revisionLoading}</p>}
      {revisionId && !revision.loading && !graph && <p role="alert" className="error-text">{labels.revisionUnavailable}</p>}
      {unpublished && <p className="wf-muted">{ru ? 'Будет запущена опубликованная версия без правок черновика.' : 'Only the published revision will run. Draft changes are excluded.'}</p>}
      {!rightsReady && <p role="status">{catalog.error ?? (ru
        ? 'Права агентов ещё не загружены.' : 'Agent permissions have not loaded yet.')}</p>}
      {graph && <section className="wf-run-preview" aria-label={ru ? 'План запуска' : 'Run plan'}>
        <strong>{ru ? 'Агенты' : 'Agents'} · {assignments.size}</strong>
        {graph.nodes.some(n => n.kind === 'approval') && <span>{ru ? 'Согласования' : 'Approvals'} · {graph.nodes.filter(n => n.kind === 'approval').length}</span>}
        {graph.nodes.some(n => n.executableCheck) && <span>{ru ? 'Команды' : 'Commands'} · {graph.nodes.filter(n => n.executableCheck).length}</span>}
        {assignments.size > 0 && <ul>{plannedAgents(graph).map(node =>
          <li key={node.id}><bdi><Icon name="agent" size={15} />{assignments.get(node.id)}</bdi>
            {!assignments.get(node.id)?.split(' · ').includes(node.label) && <span>{node.label}</span>}
            {!noAgentFileTools && node.kind === 'agent' && <WorkflowRights compact revision={availableAgents.find(item => item.id === node.agentRevisionId)} />}
            {node.previousAgentOutput && <small>{ru ? 'Получит результат предыдущего агента' : 'Receives previous agent output'}</small>}
            {node.browser && <small>{ru ? 'Потребуется открыть браузер шага' : 'Open the step browser when prompted'}</small>}
            {toolProblems?.has(node.id) && <p className="error-text" role="alert">{toolProblems.get(node.id)}</p>}
          </li>)}</ul>}
        {noAgentFileTools && <small>{ru
          ? 'Агенты не могут записывать файлы. Для создания файла включите write у нужного агента и обновите его ревизию в схеме.'
          : 'Agents cannot write files. To create a file, enable write for the appropriate agent and update its revision in the workflow.'}</small>}
      </section>}
      <Textarea spellCheck={true} label={labels.input} placeholder={ru ? 'Что нужно сделать?' : 'What should the workflow do?'} value={input} onChange={event => setInput(event.currentTarget.value)}
        maxLength={MAX_WORKFLOW_INPUT_LENGTH} rows={4} disabled={busy || Boolean(preview)} />
      {busy && <p role="status">{preview ? labels.running : labels.preparing}</p>}
      {preview && <WorkflowCheckReview preview={preview} />}
      <DialogActions>
        {!preview && <Button className="button" variant="default" type="button" disabled={busy} onClick={onClose}>{cancel}</Button>}
        {preview && <Button className="button" variant="default" type="button" disabled={busy}
          onClick={() => { setPreview(undefined); setError(undefined) }}>{labels.edit}</Button>}
        <Button className="button button-primary" type="submit" disabled={busy || !canRun}>
          {preview ? labels.confirm : labels.run}
        </Button>
      </DialogActions>
    </form>
  </Dialog>
}

function WorkflowCheckReview({ preview }: { preview: WorkflowCheckPreview }) {
  const { locale } = useInterfaceLocale()
  const labels = workflowRunMessages[locale].review
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => { heading.current?.focus() }, [preview])
  return <section className="workflow-check-review" aria-label={labels.title}>
    <h3 ref={heading} tabIndex={-1}>{labels.title}</h3>
    <p>{labels.consent}</p>
    <p>{labels.directory} <code><bdi>{showDirectionControls(preview.cwd)}</bdi></code></p>
    {preview.expiresAt && <p>{labels.expires} <time dateTime={preview.expiresAt}>{new Date(preview.expiresAt).toLocaleTimeString(workflowDateLocale[locale])}</time>.</p>}
    <ol>
      {preview.checks.map(check => <li key={check.nodeId}>
        <strong>{check.label}</strong>
        <dl>
          <div><dt>{labels.program}</dt><dd><code><bdi>{showDirectionControls(check.executable)}</bdi></code></dd></div>
          <div><dt>{labels.args}</dt><dd><code><bdi>{showDirectionControls(JSON.stringify(check.args))}</bdi></code></dd></div>
          <div><dt>{labels.timeout}</dt><dd>{check.timeoutMs} {labels.milliseconds}</dd></div>
          <div><dt>SHA-256</dt><dd><code>{check.sha256}</code></dd></div>
        </dl>
      </li>)}
    </ol>
  </section>
}

function showDirectionControls(text: string): string {
  return text.replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
    character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

export function WorkflowRuns({ project, projects = [], revisions, initialRunId, initialChatId, onSelectRun, onWorkflows, onRequests, onOpenChat }: {
  revisions: readonly AgentRevision[]; initialChatId?: string; onSelectRun(projectId: string, runId: string): void
  project?: Project; projects?: readonly Project[]; initialRunId?: string; onWorkflows(): void; onRequests(): void;
  onOpenChat(projectId: string, conversationId: string, turnId?: string): void
}) {
  const { locale } = useInterfaceLocale()
  const { runs: labels, status } = workflowRunMessages[locale]
  const [creating, create] = useState(false)
  const [selectedId, select] = useState(initialRunId)
  const [refresh, reload] = useState(0)
  const list = useMemo((): DesktopRequest => ({ type: 'workflow.run.list', projectId: project?.id }), [project?.id])
  const runs = useWorkflowQuery<{ runs: WorkflowRunSummary[] }>(list, refresh, true)
  const activeId = selectedId ?? runs.value?.runs[0]?.id
  // Keep the inspected run stable when a different run moves to the top during polling.
  useEffect(() => {
    if (runs.error || !runs.value) return
    if (!selectedId || !runs.value.runs.some(run => run.id === selectedId)) select(runs.value.runs[0]?.id)
  }, [selectedId, runs.value, runs.error])
  const detail = useMemo((): DesktopRequest | undefined => activeId ? { type: 'workflow.run.get', runId: activeId } : undefined, [activeId])
  const run = useWorkflowQuery<WorkflowRun>(detail, refresh, true)
  const selectedRun = run.value
  const observedAt = useMemo(() => Date.now(), [selectedRun])
  // The detail refreshes faster than the list. Keep the selected row on the latest known outcome.
  const visibleRuns = runs.value?.runs.map(item =>
    selectedRun?.id === item.id && selectedRun.updatedAt >= item.updatedAt ? selectedRun : item) ?? []
  const revisionId = selectedRun?.revisionId
  const source = useMemo((): DesktopRequest | undefined =>
    revisionId ? { type: 'workflow.revision.get', revisionId } : undefined, [revisionId])
  const publication = useWorkflowQuery<WorkflowRevision>(source, 0, false)
  const assignments = useMemo(() => agentAssignments(publication.value, revisions), [publication.value, revisions])
  const ru=locale==='ru'
  const active=selectedRun?.activations.filter(a=>!a.supersededByReworkId)??[]
  const graph=publication.value?.id===selectedRun?.revisionId?publication.value?.graph:undefined
  const finalReview=active.findLast(a=>a.kind==='agent')
  const verdict=finalReview?.result?.format==='verdict'?finalReview.result.value:undefined
  const reviewed=graph?.nodes.find(n=>n.id===finalReview?.nodeId)?.reviewRetry?.shared &&
    (selectedRun?.status==='succeeded'||selectedRun?.status==='failed') && verdict
    ? active.findLast(a=>a.kind==='agent'&&a.resultFormat==='text'&&a.status==='succeeded') : undefined
  const attention=active.find(a=>a.waitingForBrowser||a.status==='waiting_approval'||a.resultRecovery)||
    active.findLast(a=>a.status==='interrupted'||a.status==='failed'||a.status==='running'||a.status==='queued')
  const stepList=useRef<HTMLOListElement>(null)
  const returning = useRef(initialChatId)
  const goTo=(id:string)=>{
    const item=Array.from(stepList.current?.querySelectorAll<HTMLElement>(':scope > li')??[]).find(el=>el.dataset.activation===id)
    item?.focus({preventScroll:true});item?.scrollIntoView({block:'center'})
  }

  useEffect(() => {
    const id = returning.current
    if (!id || !selectedRun) return
    const step = selectedRun.activations.find(item => item.conversationId === id ||
      item.attempts?.some(attempt => attempt.conversationId === id))
    if (step) { returning.current = undefined; goTo(step.id) }
  }, [selectedRun])

  return <main className="simple-screen workflow-runs-screen">
    <header className="workflow-runs-heading wf-page-title">
      <h1>{labels.title}</h1>
      <Button className="button" variant="default" onClick={onWorkflows}>{labels.workflows}</Button>
      <Button className="button button-primary" disabled={!project} onClick={() => create(true)}>{labels.new}</Button>
    </header>
    {!project && <p className="wf-muted">{labels.projectRequired}</p>}
    {(runs.error ?? run.error) && <p role="alert" className="error-text">{runs.error ?? run.error}</p>}
    <div className="workflow-runs-grid">
      <ul className="wf-library-list" aria-label={labels.list}>
        {runs.loading && <li role="status">{labels.loading}</li>}
        {visibleRuns.map(item => <li key={item.id}>
          <button type="button" className="wf-library-entry" aria-current={item.id === activeId || undefined} onClick={() => onSelectRun(item.projectId, item.id)}>
            <span className="wf-library-name"><strong>{item.workflowName} · v{item.revisionNumber}</strong><StatusBadge label={status[item.status]} tone={runExecution(item.status)}/></span>
            <small className="pp-run-age">{item.id.slice(0,8)} · <time dateTime={item.updatedAt}>{new Date(item.updatedAt).toLocaleString(locale,{dateStyle:'short',timeStyle:'short'})}</time></small>
          </button>
        </li>)}
      </ul>
      {selectedRun ? <section className="workflow-run-detail" aria-label={labels.detail}>
        <h2>{selectedRun.workflowName} · v{selectedRun.revisionNumber}</h2>
        <p role="status">{status[selectedRun.status]}</p>
        {reviewed && verdict && <section className="pp-proposal">
          <strong>{verdict.verdict==='PASS'&&selectedRun.status==='succeeded'?
            (ru?'Проверенный текст':'Reviewed text'):(ru?'Последняя версия · Не одобрено':'Latest draft · Not approved')}</strong>
          <WorkflowStepOutput text={reviewed.correctedResult??reviewed.text}/>
          {verdict.verdict!=='PASS'&&<div>{finalReview?.label} · {verdict.summary}</div>}
        </section>}
        {publication.error && <p className="error-text" role="alert">{publication.error}</p>}
        {selectedRun.status === 'interrupted' && <div className="wf-interrupted">
          <p>{ru ? 'Проверьте результат в чате шага и в проекте перед новым запуском. Автоматического повтора не будет.' :
            'Check the step chat and project before starting again. The action will not be retried automatically.'}</p>
          <Button className="button button-small" variant="default" onClick={onRequests}>{labels.requests}</Button>
        </div>}
        <div className="pp-run-facts">
          <span><Icon name="flow" size={15}/>{ru?'Шагов запущено':'Steps started'}: {active.length}</span>
          <span><Icon name="check" size={15}/>{ru?'Успешно':'Succeeded'}: {active.filter(a=>a.status==='succeeded').length}</span>
          <span title={selectedRun.id}>#{selectedRun.id.slice(0,8)}</span>
          {attention&&<button type="button" className="pp-button" onClick={()=>goTo(attention.id)}>
            <Icon name="focus" size={15}/>{ru?'К шагу':'Go to'}: <bdi>{attention.label}</bdi>
          </button>}
        </div>
        <WorkflowMetrics observedAt={observedAt} run attempts={selectedRun.activations.flatMap(step => step.attempts ?? [])} />
        {selectedRun.partialAcceptance && <WorkflowPartialAcceptance receipt={selectedRun.partialAcceptance}
          label={selectedRun.activations.find(step => step.id === selectedRun.partialAcceptance?.activationId)?.label} />}
        {selectedRun.error && <p role={selectedRun.status === 'accepted_partial' ? undefined : 'alert'} className="error-text">{selectedRun.error}</p>}
        <WorkflowRunActions key={selectedRun.id + '/' + selectedRun.nextNodeId} run={selectedRun}
          recipient={publication.value?.graph.nodes.find(node => node.id === selectedRun.nextNodeId)?.label} onChanged={() => reload(value => value + 1)} />
        <WorkflowRunExport key={`export:${selectedRun.id}`} run={selectedRun} />
        {selectedRun.status === 'waiting_approval' && <Button className="button" variant="default" onClick={onRequests}>{labels.requests}</Button>}
        <WorkflowArtifacts key={`artifacts:${selectedRun.id}`} run={selectedRun} />
        {selectedRun.input && <Disclosure label={<>{labels.input}</>}><pre>{selectedRun.input}</pre></Disclosure>}
        {selectedRun.rework && <Disclosure label={<>{labels.feedback}</>}><pre>{selectedRun.rework.feedback}</pre></Disclosure>}
        {publication.value?.id === selectedRun.revisionId && <WorkflowLiveGraph key={selectedRun.id}
          graph={publication.value.graph} run={selectedRun} revisions={revisions} onSelectStep={goTo} />}
        <WorkflowParallelProgress run={selectedRun} projects={projects} onOpenChat={onOpenChat} />
        <ol className="workflow-steps" ref={stepList} aria-label={labels.steps}>
          {selectedRun.activations.map(step => {
            const lane = selectedRun.parallel?.lanes.find(item => item.nodeId === step.nodeId)
            return <WorkflowStep key={step.id} step={step} runId={selectedRun.id} runVersion={selectedRun.controlVersion}
              observedAt={observedAt} projectId={lane?.projectId ?? selectedRun.projectId} agent={assignments.get(step.nodeId)}
              onChanged={() => reload(value => value + 1)} showChat={lane?.activationId !== step.id}
              onOpenChat={(conversationId, turnId) => onOpenChat(lane?.projectId ?? selectedRun.projectId, conversationId, turnId)} />
          })}
        </ol>
        {selectedRun.approvals.length > 0 && <Disclosure label={<>{labels.approvals}</>}>
          <ol className="workflow-steps" aria-label={labels.approvals}>
            {selectedRun.approvals.map(approval => <li key={approval.id}>
              <strong>{approval.question}</strong><span>{status[approval.status]}</span>
              {approval.supersededByReworkId && <span>{labels.superseded}</span>}
              <Disclosure label={<>{labels.evidence}</>}><pre>{approval.evidence.text}</pre></Disclosure>
            </li>)}
          </ol>
        </Disclosure>}
        <WorkflowDiscussion key={`discussion:${selectedRun.id}`} runId={selectedRun.id} />
      </section> : !runs.loading && !activeId && !visibleRuns.length && project && !runs.error && <div className="wf-empty-runs">
        <Icon name="flow" size={28}/>
        <strong>{labels.empty}</strong>
        <p>{ru?'Выберите схему и опишите задачу. Здесь появятся этапы работы и ответы агентов.':'Choose a workflow and describe the task. Steps and agent replies will appear here.'}</p>
        <Button className="button button-primary" onClick={()=>create(true)}>{ru?'Запустить схему':'Run workflow'}</Button>
      </div>}
    </div>
    {creating && project && <StartWorkflow key={project.id} project={project} revisions={revisions} onClose={() => create(false)} onStarted={started => {
      create(false); onSelectRun(started.projectId, started.id)
    }} />}
  </main>
}

function WorkflowStep({ step, agent, observedAt, projectId, runId, runVersion, showChat, onChanged, onOpenChat }: {
  agent?: string; projectId: string; observedAt: number
  step: WorkflowActivation; runId: string; runVersion: number; showChat: boolean;
  onChanged(): void; onOpenChat(conversationId: string, turnId?: string): void
}) {
  const { locale } = useInterfaceLocale()
  const { status, cancel, commandError, step: labels } = workflowRunMessages[locale]
  const branches = workflowEditorMessages[locale].branches
  const [confirmedAttempt, setConfirmedAttempt] = useState<number>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const attempts = step.attempts ?? []
  const latest = attempts.at(-1)
  const currentAttempt = latest?.number
  const inspect = (attempt: WorkflowAttempt) => <WorkflowInspection key={attempt.turnId} label={step.label}
    projectId={projectId} runId={runId} activationId={step.id} attempt={attempt} onOpenChat={onOpenChat} />
  const outgoing = useRef<{ expectedAttempt: number; requestId: string } | undefined>(undefined)
  const conversationId = step.conversationId
  const canConfirm = step.canRetry && confirmedAttempt === currentAttempt

  async function retry() {
    if (!canConfirm || currentAttempt === undefined || busy) return
    if (outgoing.current?.expectedAttempt !== currentAttempt) {
      outgoing.current = { expectedAttempt: currentAttempt, requestId: crypto.randomUUID() }
    }
    setBusy(true)
    setError(undefined)
    try {
      await request<WorkflowRun>({ type: 'workflow.activation.retry', runId, activationId: step.id, ...outgoing.current })
      setConfirmedAttempt(undefined)
      onChanged()
    } catch (failure) { setError(displayError(failure) ?? commandError) }
    finally { setBusy(false) }
  }

  return <li tabIndex={-1} data-activation={step.id} data-state={step.status}>
    <strong>{step.label}</strong><span>{step.waitingForBrowser ? labels.waitingForBrowser : status[step.status] ?? step.status}</span>
    {agent && <span className="wf-agent-binding"><Icon name="agent" size={13}/>{agent}</span>}
    <WorkflowMetrics observedAt={observedAt} attempts={attempts} />
    {latest && inspect(latest)}
    {step.projectActions && <Disclosure label={<>{locale === 'ru' ? 'Действия в проекте' : 'Project actions'} · {step.projectActions.length}</>}>
      <ol>{step.projectActions.map((action, index) => <li key={index}>
        <code>{action.name}</code> · {action.status === 'unknown' ? status.interrupted : status[action.status]}
      </li>)}</ol>
    </Disclosure>}
    {step.supersededByReworkId && <span>{labels.superseded}</span>}
    {step.visitNumber && <span>{labels.visit(step.visitNumber)}</span>}
    {step.branch && <span>{labels.transition(branches[step.branch])}</span>}
    {step.checkExecution && <ExecutableCheckResult execution={step.checkExecution} runId={runId} activationId={step.id} />}
    <WorkflowStepOutput
      text={step.text ?? (step.kind === 'join' && step.result?.format === 'json' ? JSON.stringify(step.result.value, null, 2) : undefined)}
      correctedResult={step.correctedResult} />
    {step.error && <p className="error-text">{step.error}</p>}
    {step.browser && step.status === 'queued' && <p>{labels.browserHint}</p>}
    {conversationId && showChat && <Button className="button button-small" variant="default"
      onClick={() => onOpenChat(conversationId, step.turnId)}>{labels.openChat}</Button>}
    {step.resultRecovery && <WorkflowResultRecovery key={`${step.resultRecovery.kind}:${step.resultRecovery.turnId}:${step.resultRecovery.evidenceHash}`}
      step={step} recovery={step.resultRecovery} runId={runId} runVersion={runVersion} onChanged={onChanged} />}
    {attempts.length > 1 && <Disclosure label={<>{labels.attempts(attempts.length)}</>}>
      <ol className="workflow-attempts">
        {attempts.map(attempt => <li key={attempt.number}>
          <strong>{labels.attempt(attempt.number)}</strong><span>{status[attempt.status] ?? attempt.status}</span>
          <WorkflowMetrics observedAt={observedAt} attempts={[attempt]} />
          {attempt !== latest && inspect(attempt)}
          {attempt.error && <p className="error-text">{attempt.error}</p>}
          <Button className="button button-small" variant="default" onClick={() => onOpenChat(attempt.conversationId, attempt.turnId)}>
            {labels.attemptChat(attempt.number)}
          </Button>
        </li>)}
      </ol>
    </Disclosure>}
    {step.canRetry && <Button className="button button-small" variant="default" onClick={() => { setError(undefined); setConfirmedAttempt(currentAttempt) }}>{labels.retry}</Button>}
    {confirmedAttempt !== undefined && <Dialog opened icon="refresh" title={labels.retry} onClose={() => setConfirmedAttempt(undefined)}
      busy={busy} closeOnClickOutside={false}>
      <div className="workflow-run-form">
        <p>{labels.retryDescription(step.label)}</p>
        {!canConfirm && <p role="status">{labels.updated}</p>}
        {error && <p role="alert" className="error-text">{error}</p>}
        <div className="agent-chat-actions">
          <Button className="button" variant="default" data-autofocus disabled={busy} onClick={() => setConfirmedAttempt(undefined)}>{cancel}</Button>
          <Button className="button button-primary" disabled={busy || !canConfirm} onClick={() => { void retry() }}>{labels.confirmRetry}</Button>
        </div>
      </div>
    </Dialog>}
    {step.turnId && <WorkflowRework runId={runId} step={step} turnId={step.turnId} version={runVersion} onChanged={onChanged} />}
  </li>
}

function ExecutableCheckResult({ execution, runId, activationId }: { execution: WorkflowCheckExecution; runId: string; activationId: string }) {
  const { locale } = useInterfaceLocale()
  const { execution: labels, commandError } = workflowRunMessages[locale]
  const [output, setOutput] = useState<WorkflowCheckExecution>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string>()
  const pending = useRef(false)
  const { stdout, stderr, stdoutTruncated, stderrTruncated } = output ?? execution
  const reason = execution.reason && Object.hasOwn(labels.reasons, execution.reason)
    ? labels.reasons[execution.reason as keyof typeof labels.reasons] : undefined

  async function loadOutput() {
    if (pending.current || output || !(execution.stdoutTruncated || execution.stderrTruncated)) return
    pending.current = true
    setLoading(true)
    setError(undefined)
    try {
      const response = await request<WorkflowCheckOutput>({ type: 'workflow.check.output', runId, activationId })
      if (response.kind !== 'workflow_check_output' || response.runId !== runId || response.activationId !== activationId) {
        throw new Error(labels.invalidOutput)
      }
      setOutput(response.checkExecution)
    }
    catch (failure) { setError(displayError(failure) ?? commandError) }
    finally { pending.current = false; setLoading(false) }
  }

  return <div className="workflow-check-result">
    <p>{labels.status[execution.status]}</p>
    {execution.exitCode !== undefined && <p>{labels.exit(execution.exitCode)}</p>}
    {reason && <p>{reason}</p>}
    {(stdout || stderr || stdoutTruncated || stderrTruncated) && <Disclosure onToggle={event => {
      if (event.currentTarget.open) void loadOutput()
    }} label={<>{labels.output}</>}>
      {loading && <p role="status">{labels.loading}</p>}
      {error && <><p role="alert" className="error-text">{error}</p>
        <Button className="button button-small" variant="default" onClick={() => { void loadOutput() }}>{labels.reload}</Button></>}
      {(stdout || stdoutTruncated) && <div><strong>{labels.stdout}</strong>
        <pre tabIndex={0}>{stdout}</pre>{stdoutTruncated && <p>{labels.truncated}</p>}</div>}
      {(stderr || stderrTruncated) && <div><strong>{labels.stderr}</strong>
        <pre tabIndex={0}>{stderr}</pre>{stderrTruncated && <p>{labels.truncated}</p>}</div>}
    </Disclosure>}
  </div>
}

function WorkflowRunActions({ run, recipient, onChanged }: { run: WorkflowRun; recipient?: string; onChanged(): void }) {
  const [note, setNote] = useState('')
  const { locale } = useInterfaceLocale()
  const { control: labels, parallel, commandError } = workflowRunMessages[locale]
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const [error, setError] = useState<string>()
  const pending = useRef(false)
  const outgoing = useRef<Omit<Extract<DesktopRequest, {type: 'workflow.run.control'}>, 'type' | 'runId'> | undefined>(undefined)
  const available = !terminalStates.has(run.status) && run.desiredState !== 'cancelled'

  async function control(action: WorkflowRunControlAction) {
    if (!available || pending.current) return
    const instruction = action === 'resume' && run.nextNodeId && note.trim()
      ? { nodeId: run.nextNodeId, text: note.trim() } : undefined
    if (outgoing.current?.action !== action || outgoing.current.expectedVersion !== run.controlVersion ||
        outgoing.current.instruction?.text !== instruction?.text) {
      outgoing.current = { action, requestId: crypto.randomUUID(), expectedVersion: run.controlVersion, instruction }
    }
    pending.current = true
    setBusy(true)
    setError(undefined)
    try {
      await request<WorkflowRun>({ type: 'workflow.run.control', runId: run.id, ...outgoing.current })
      setConfirm(false)
      onChanged()
    } catch (failure) { setError(displayError(failure) ?? commandError) }
    finally { pending.current = false; setBusy(false) }
  }

  if (!available && !confirm) return null
  return <>
    {available && run.nextNodeId && <Textarea autosize minRows={2} maxRows={5} value={note}
      disabled={busy} maxLength={MAX_WORKFLOW_REWORK_FEEDBACK_LENGTH}
      label={locale === 'ru' ? 'Уточнение для следующего шага' : 'Instruction for the next step'}
      description={(recipient ?? run.nextNodeId) + (locale === 'ru'
        ? ' · Получит сообщение при возобновлении. Можно оставить пустым.'
        : ' · Will receive the message on resume. Optional.')}
      onChange={event => setNote(event.currentTarget.value)} />}
    {available && <div className="workflow-run-actions" aria-label={labels.region}>
      {run.desiredState === 'running'
        ? <Button className="button" variant="default" disabled={busy} onClick={() => { void control('pause') }}>{labels.pause}</Button>
        : <Button className="button" variant="default" disabled={busy} onClick={() => { void control('resume') }}>{labels.resume}</Button>}
      <Button className="button" variant="default" disabled={busy} onClick={() => { setError(undefined); setConfirm(true) }}>{labels.stop}</Button>
    </div>}
    {error && !confirm && <p role="alert" className="error-text">{error}</p>}
    {confirm && <Dialog opened icon="square" title={labels.stop} onClose={() => setConfirm(false)}
      busy={busy} closeOnClickOutside={!busy}>
      <div className="workflow-run-form">
        <p>{run.parallel ? parallel.stop : labels.description}</p>
        {error && <p role="alert" className="error-text">{error}</p>}
        <div className="agent-chat-actions">
          <Button className="button" variant="default" disabled={busy} onClick={() => setConfirm(false)}>{labels.continue}</Button>
          <Button className="button button-primary" disabled={busy || !available} onClick={() => { void control('cancel') }}>{labels.confirm}</Button>
        </div>
      </div>
    </Dialog>}
  </>
}

function ApprovalCard({ approval, project, onDecided }: { approval: WorkflowApproval; project?: Project; onDecided(): void }) {
  const { locale } = useInterfaceLocale()
  const labels = workflowRunMessages[locale]
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const outgoing = useRef<{ decision: 'approve' | 'reject'; requestId: string } | undefined>(undefined)
  async function decide(decision: 'approve' | 'reject') {
    if (busy) return
    if (outgoing.current?.decision !== decision) outgoing.current = { decision, requestId: crypto.randomUUID() }
    setBusy(true)
    setError(undefined)
    try {
      await request<WorkflowRun>({ type: 'workflow.approval.decide', approvalId: approval.id, expectedVersion: approval.version, evidenceHash: approval.evidenceHash, ...outgoing.current })
      onDecided()
    } catch (failure) { setError(displayError(failure) ?? labels.commandError) }
    finally { setBusy(false) }
  }
  return <article className="workflow-approval-card">
    {project && <p className="wf-muted">{project.title}</p>}
    <h2>{approval.question}</h2>
    <Disclosure label={<>{labels.runs.evidence}</>}><pre>{approval.evidence.text}</pre></Disclosure>
    {error && <p role="alert" className="error-text">{error}</p>}
    <div className="agent-chat-actions">
      <Button className="button" variant="default" disabled={busy} onClick={() => { void decide('reject') }}>{labels.inbox.reject}</Button>
      <Button className="button button-primary" disabled={busy} onClick={() => { void decide('approve') }}>{labels.inbox.approve}</Button>
    </div>
  </article>
}

export function WorkflowApprovals({ projects, onOpenProject, onOpenRun, onOpenChat }: {
  projects: readonly Project[]; onOpenProject(projectId: string): void;
  onOpenRun(projectId: string, runId: string): void; onOpenChat(projectId: string, conversationId: string, turnId?: string): void
}) {
  const { locale } = useInterfaceLocale()
  const labels = workflowRunMessages[locale].inbox
  const [refresh, reload] = useState(0)
  const command = useMemo((): DesktopRequest => ({ type: 'workflow.approval.list' }), [])
  const inbox = useWorkflowQuery<{ approvals: WorkflowApproval[] }>(command, refresh, true)
  return <main className="simple-screen workflow-runs-screen pp-surface pp-requests">
    <div className="pp-canvas">
    <header className="pp-heading"><h1>{labels.title}</h1></header>
    {inbox.loading && <p role="status">{labels.loading}</p>}
    {inbox.error && <p role="alert" className="error-text">{inbox.error}</p>}
    {inbox.value?.approvals.length === 0 && <p>{labels.empty}</p>}
    {inbox.value?.approvals.map(approval => <ApprovalCard key={`${approval.id}:${approval.version}`} approval={approval}
      project={projects.find(project => project.id === approval.projectId)} onDecided={() => reload(value => value + 1)} />)}
    <HumanQuestionsPane projects={projects} onOpenChat={onOpenChat} />
    <RecoveryInbox projects={projects} onOpenProject={onOpenProject} onOpenRun={onOpenRun} onOpenChat={onOpenChat} />
    </div>
  </main>
}
