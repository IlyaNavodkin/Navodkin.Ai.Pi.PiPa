import {useMemo,useRef,useState} from 'react'
import {Icon} from '../ui/lucide'
import {arrange,GraphHistory,optionalSources} from './workflow-plan'
import { createPortal } from 'react-dom'
import { Button, Modal } from '@mantine/core'
import { useInterfaceLocale } from '../locale-provider'
import { RevisionExport } from '../revision-export'
import { WorkflowCanvas, type CanvasInstance, type GraphSelection } from './workflow-canvas'
import { formatWorkflowIssue, workflowEditorMessages } from './workflow-editor-messages'
import { WorkflowInspector } from './workflow-inspector'
import { insertionEdge, insertAgent } from './workflow-insert'
import { draftDifferences, type WorkflowWorkspace } from './workflow-drafts'
import type { WorkflowRevision } from '../../../../packages/contracts/workflow'
import {
  connectError, kindLabels, newWorkflow, validateWorkflow, type AgentRevision, type Branch, type MockWorkflow,
  type NodeKind, type WorkflowGraph,
} from './workflow-model'
import './workflows.css'

export { createExampleWorkflows } from './workflow-model'
export type { MockWorkflow } from './workflow-model'
export type { WorkflowWorkspace } from './workflow-drafts'

interface WorkflowsScreenProps {
  workflows: MockWorkflow[]
  onChange: (workflows: MockWorkflow[]) => void
  revisions: readonly AgentRevision[]
  inspectorHost?: HTMLElement | null
}

type UpdateGraph = (update: (graph: WorkflowGraph) => WorkflowGraph) => void
type WorkflowEntry = { id: string; draft: WorkflowGraph; draftVersion?: number; revisions: readonly { id?: string; number: number; draftVersion?: number }[] }

interface WorkflowEditorProps {
  recovery?: {
    baseVersion: number
    restored: boolean
    storageError: boolean
    onCopy(id: string): Promise<void>
    onDiscard(): void
  }
  onLaunch?: (revisionId: string, unpublished: boolean) => void
  workflow: WorkflowEntry
  graph: WorkflowGraph
  onEdit: UpdateGraph
  onSave: (graph: WorkflowGraph, publish: boolean) => Promise<WorkflowEntry>
  onOpenRevision?: (id: string) => Promise<WorkflowRevision>
  revisions: readonly AgentRevision[]
  inspectorHost?: HTMLElement | null
  rail: React.ReactNode
}

type Notice = { kind: 'success' | 'error'; lines: string[] }

function WorkflowEditor({ workflow, graph, recovery, onEdit, onSave, onOpenRevision, onLaunch, revisions, inspectorHost, rail }: WorkflowEditorProps) {
  const { locale } = useInterfaceLocale()
  const text = workflowEditorMessages[locale]
  const labels = text.editor
  const [selection, select] = useState<GraphSelection>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [busy, setBusy] = useState(false)
  const [discard, confirmDiscard] = useState(false)
  const copyId = useRef<string | undefined>(undefined)
  const [revision, viewRevision] = useState<WorkflowRevision>()
  const request = useRef(false)
  const canvas = useRef<HTMLDivElement>(null)
  const flow = useRef<CanvasInstance>(null)
  const latest = workflow.revisions.at(-1)
  const dirty = graph !== workflow.draft
  const conflict = recovery && recovery.baseVersion !== workflow.draftVersion
  const differences = useMemo(() => conflict ? draftDifferences(workflow.draft, graph) : undefined, [conflict, workflow.draft, graph])
  const launch = revision ?? latest
  const unpublished = !revision && (dirty || latest?.draftVersion !== workflow.draftVersion)
  const displayedGraph = revision?.graph ?? graph
  const ru=locale==='ru'
  const history=useRef(new GraphHistory())
  const problems=useMemo(()=>validateWorkflow(displayedGraph,revisions,locale),[displayedGraph,revisions,locale])
  const issues = useMemo(() => {
    const byNode = new Map<string, string>()
    for (const issue of problems) {
      if (issue.nodeId && !byNode.has(issue.nodeId)) byNode.set(issue.nodeId, formatWorkflowIssue(issue, displayedGraph, locale))
    }
    return byNode
  }, [problems, displayedGraph, locale])
  const hazards=useMemo(()=>optionalSources(displayedGraph),[displayedGraph])
  const [details,expand]=useState(false)
  const [query,filter]=useState('')
  function focusNode(id:string){
    const node=displayedGraph.nodes.find(n=>n.id===id)
    if(!node)return
    select({kind:'node',id})
    void flow.current?.setCenter(node.position.x+100,node.position.y+48,{zoom:1,duration:150})
  }
  function undo(direction:'undo'|'redo'){
    if(revision||request.current)return
    const next=history.current.step(direction,graph)
    if(!next)return
    onEdit(()=>next);select(null);setNotice(null)
  }
  function fitGraph() {
    requestAnimationFrame(() => { void flow.current?.fitView({ padding: 0.08, maxZoom: 1.15, duration: 180 }) })
  }
  function layout(){
    edit(arrange)
    fitGraph()
  }

  function edit(update: Parameters<UpdateGraph>[0],key?:string) {
    if (revision||request.current) return
    history.current.push(graph,key)
    setNotice(null)
    onEdit(update)
  }

  function check() {
    const lines = problems.map(issue => formatWorkflowIssue(issue, graph, locale))
    if (lines.length || hazards.length) expand(true)
    else if (details) { expand(false); fitGraph() }
    if(problems[0]?.nodeId)focusNode(problems[0].nodeId)
    setNotice(lines.length ? { kind: 'error', lines } : { kind: 'success', lines: [labels.valid] })
    return lines.length === 0
  }

  async function saveCopy() {
    if (request.current || revision || !recovery) return
    request.current = true
    setBusy(true)
    setNotice(null)
    try {
      copyId.current ??= crypto.randomUUID()
      await recovery.onCopy(copyId.current)
    } catch (error) {
      setNotice({ kind: 'error', lines: [error instanceof Error ? error.message : labels.saveError] })
    } finally { request.current = false; setBusy(false) }
  }

  async function save(publish: boolean) {
    if (request.current || revision || conflict || (publish && !check())) return
    request.current = true
    setBusy(true)
    try {
      const saved = await onSave(graph, publish)
      history.current.barrier()
      const published = publish && saved.revisions.at(-1)
      setNotice({ kind: 'success', lines: [published ? labels.publishedNotice(published.number) : labels.saved] })
    } catch (error) {
      setNotice({ kind: 'error', lines: [error instanceof Error ? error.message : labels.saveError] })
    } finally {
      request.current = false
      setBusy(false)
    }
  }

  async function open(id: string) {
    if (!onOpenRevision || request.current) return
    request.current = true
    setBusy(true)
    setNotice(null)
    try { viewRevision(await onOpenRevision(id)); select(null) }
    catch (error) { setNotice({ kind: 'error', lines: [error instanceof Error ? error.message : labels.revisionError] }) }
    finally { request.current = false; setBusy(false) }
  }

  function addNode(kind: NodeKind) {
    if(graph.nodes.length>=64){setNotice({kind:'error',lines:[ru?'Не более 64 узлов в схеме.':'A workflow can contain up to 64 nodes.']});return}
    if ((kind === 'start' || kind === 'fanout' || kind === 'join') && graph.nodes.some(node => node.kind === kind)) return
    const id = crypto.randomUUID()
    const bounds = canvas.current?.getBoundingClientRect()
    const center = bounds && flow.current?.screenToFlowPosition({
      x: bounds.left + bounds.width * 0.39,
      y: bounds.top + bounds.height * 0.69,
    }, { snapToGrid: true })
    const position = center ?? { x: 180, y: 180 }
    while (graph.nodes.some((node) => Math.abs(node.position.x - position.x) < 150 && Math.abs(node.position.y - position.y) < 72)) {
      position.y += 84
    }
    edit((draft) => ({ ...draft, nodes: [...draft.nodes, {
      id, kind, label: kind === 'fanout' || kind === 'join' ? text.kinds[kind] : kindLabels[kind], detail: '', position,
      ...(kind === 'check' || kind === 'condition' ? { predicate: { source: { type: 'run_input' }, operator: 'contains', value: '' } as const } : {}),
    }] }))
    select({ kind: 'node', id })
  }

  function connect(source: string, target: string, branch: Branch) {
    if(graph.edges.length>=192){setNotice({kind:'error',lines:[ru?'Не более 192 связей.':'Up to 192 edges.']});return}
    const error = connectError(graph, source, target, branch)
    if (error) {
      setNotice({ kind: 'error', lines: [text.connectErrors[error]] })
      return
    }
    const id = crypto.randomUUID()
    edit((draft) => ({ ...draft, edges: [...draft.edges, { id, source, target, branch }] }))
  }

  function retarget(edgeId: string, target: string) {
    const edge = graph.edges.find((candidate) => candidate.id === edgeId)
    if (!edge || edge.target === target) return
    const error = connectError({ ...graph, edges: graph.edges.filter((candidate) => candidate.id !== edgeId) }, edge.source, target, edge.branch)
    if (error) {
      setNotice({ kind: 'error', lines: [text.connectErrors[error]] })
      return
    }
    edit((draft) => ({ ...draft, edges: draft.edges.map((candidate) => candidate.id === edgeId ? { ...candidate, target } : candidate) }))
  }

  function deleteSelection() {
    if (!selection) return
    const { kind, id } = selection
    edit((draft) => ({
      ...draft,
      nodes: kind === 'node' ? draft.nodes.filter((node) => node.id !== id) : draft.nodes,
      edges: draft.edges.filter((edge) => kind === 'edge' ? edge.id !== id : edge.source !== id && edge.target !== id),
    }))
    select(null)
    // Validation may have centered the viewport on an isolated node.
    if (kind === 'node' && details && graph.nodes.length > 1) fitGraph()
  }

  const insertion = revision || busy || selection?.kind === 'node' ? undefined
    : insertionEdge(graph, selection ? graph.edges.find(edge => edge.id === selection.id) : undefined)
  function insertRevision(agentRevisionId: string) {
    const agent = revisions.find(item => item.id === agentRevisionId)
    if (!insertion || !agent || request.current) return
    const nodeId = crypto.randomUUID(), edgeId = crypto.randomUUID()
    edit(draft => insertAgent(draft, insertion, agent, nodeId, edgeId))
    select({ kind: 'node', id: nodeId })
    fitGraph()
  }

  const inspector = (
    <WorkflowInspector
      workflow={workflow}
      graph={displayedGraph}
      revisions={revisions}
      selection={selection}
      readOnly={revision !== undefined||busy}
      onOpenRevision={onOpenRevision ? id => { void open(id) } : undefined}
      onRename={(name) => edit((draft) => ({ ...draft, name }),'name')}
      onEditNode={(id, patch) => edit((draft) => ({
        ...draft, nodes: draft.nodes.map((node) => node.id === id ? { ...node, ...patch } : node),
      }),id+':'+Object.keys(patch).sort().join(','))}
      onAdd={addNode}
      onInsertAgent={insertion ? insertRevision : undefined}
      onSelectEdge={id => select({ kind: 'edge', id })}
      onConnect={connect}
      onRetarget={retarget}
      onDelete={deleteSelection}
    />
  )

  return (
    <section className={`workflows-screen${inspectorHost !== undefined ? ' workflows-screen--docked' : ''}`} aria-label={labels.region}
      onKeyDown={event=>{
        if(revision||busy||event.nativeEvent.isComposing||event.altKey||!(event.ctrlKey||event.metaKey))return
        const key=event.key.toLowerCase()
        if(key==='s'){event.preventDefault();void save(false);return}
        if((event.target as HTMLElement).closest('input,textarea,[contenteditable=true]'))return
        if(key==='z'||key==='y'){event.preventDefault();undo(key==='z'&&!event.shiftKey?'undo':'redo')}
      }}>
      {rail}
      <div className="wf-editor">
        <header className="wf-editor-header">
          <div className="wf-editor-title">
            <h1>{displayedGraph.name || labels.unnamed}</h1>
            <span className="wf-draft-state">{revision ? labels.published : dirty ? labels.changed : labels.savedState}</span>
            {!revision && recovery && !recovery.storageError && <span className="wf-draft-state">
              {recovery.restored ? (ru ? 'Восстановлены локальные правки' : 'Local edits restored')
                : (ru ? 'Локальная копия сохранена' : 'Local copy saved')}
            </span>}
            {(revision ?? latest) && <span className="wf-revision-state">v{(revision ?? latest)?.number}</span>}
            {launch?.id && onOpenRevision && <Button className="button button-small" variant="default"
              leftSection={<Icon name="play" size={13}/>} disabled={!onLaunch || busy}
              title={!onLaunch ? (ru ? 'Откройте проект' : 'Open a project') : undefined}
              onClick={() => onLaunch?.(launch.id!, unpublished)}>
              {ru ? 'Запустить' : 'Run'} v{launch.number}
            </Button>}
            {launch?.id && !onLaunch && <span className="wf-muted">{ru ? 'Откройте проект для запуска' : 'Open a project to run'}</span>}
            {launch?.id && unpublished && <span className="wf-muted">{ru ? 'Правки черновика не войдут в запуск' : 'Draft changes are excluded'}</span>}
          </div>
          <div className="wf-editor-actions">
            {revision ? <Button className="button button-small" variant="default" onClick={() => { viewRevision(undefined); select(null) }}>{labels.back}</Button> : <>
              <Button className="button button-small" variant="default" title="Ctrl / ⌘ Z" disabled={busy||!history.current.canUndo} onClick={()=>undo('undo')}>{ru?'Отменить':'Undo'}</Button>
              <Button className="button button-small" variant="default" title="Ctrl / ⌘ Shift Z" disabled={busy||!history.current.canRedo} onClick={()=>undo('redo')}>{ru?'Вернуть':'Redo'}</Button>
              <Button className="button button-small" variant="default" disabled={busy||!graph.nodes.length} onClick={layout}>{ru?'Выровнять':'Arrange'}</Button>
              <Button className="button button-small" variant="default" disabled={busy} onClick={check}>{labels.check}</Button>
              <Button className="button button-small" variant="default" disabled={busy || conflict} onClick={() => { void save(false) }}>{labels.save}</Button>
              <Button className="button button-small button-primary" disabled={busy || conflict} onClick={() => { void save(true) }}>{labels.publish}</Button>
            </>}
          </div>
        </header>
        {!revision && recovery && (conflict || recovery.restored) && <div className="wf-draft-recovery">
          {conflict && <p role="alert">
            {ru ? `Схема изменилась. Локальная копия основана на черновике №${recovery.baseVersion}. Сохранённый черновик №${workflow.draftVersion} «${workflow.draft.name}» содержит ${workflow.draft.nodes.length} шагов и ${workflow.draft.edges.length} связей.` :
              `Workflow changed. The local copy uses draft #${recovery.baseVersion}. Saved draft #${workflow.draftVersion} “${workflow.draft.name}” has ${workflow.draft.nodes.length} steps and ${workflow.draft.edges.length} connections.`}
          </p>}
          {differences && <details>
            <summary>{ru ? 'Сравнить версии' : 'Compare drafts'}</summary>
            <p>{ru ? 'Локальная копия' : 'Local copy'} · {graph.name} · {labels.nodes} {graph.nodes.length} · {labels.edges} {graph.edges.length}</p>
            <p>{ru ? 'Шаги с отличиями' : 'Changed steps'} · {differences.steps.join(', ') || '—'}</p>
            <p>{ru ? 'Различий в связях' : 'Changed connections'} · {differences.links}</p>
          </details>}
          {conflict && <Button className="button button-small" variant="default" disabled={busy} onClick={() => void saveCopy()}>
            {ru ? 'Сохранить как новую схему' : 'Save as new workflow'}
          </Button>}
          <Button className="button button-small" variant="default" disabled={busy} onClick={() => confirmDiscard(true)}>
            {ru ? 'Отбросить правки' : 'Discard edits'}
          </Button>
          {discard && <Modal opened centered title={ru ? 'Отбросить локальные правки?' : 'Discard local edits?'}
            onClose={() => confirmDiscard(false)} closeButtonProps={{ 'aria-label': ru ? 'Закрыть' : 'Close' }}>
            <p>{ru ? 'Откроется сохранённый черновик. Локальные правки этой схемы будут удалены.' :
              'The saved draft will open. Local edits for this workflow will be deleted.'}</p>
            <div className="wf-editor-actions">
              <Button variant="default" onClick={() => confirmDiscard(false)}>{ru ? 'Отмена' : 'Cancel'}</Button>
              <Button color="red" onClick={() => { confirmDiscard(false); recovery.onDiscard() }}>{ru ? 'Подтвердить сброс' : 'Confirm discard'}</Button>
            </div>
          </Modal>}
        </div>}
        <div className="wf-planbar">
          <button type="button" onClick={()=>expand(!details)} aria-expanded={details}>
            <Icon name={details?'chevron-down':'chevron-right'} size={14}/>{ru?'Проверка':'Preflight'} · {problems.length} {ru?'ошибок':'errors'} · {hazards.length} {ru?'рисков':'risks'}
          </button>
          <span>{ru?'Агенты':'Agents'} {displayedGraph.nodes.filter(n=>n.kind==='agent').length}</span>
          <span>{ru?'Согласования':'Approvals'} {displayedGraph.nodes.filter(n=>n.kind==='approval').length}</span>
          <span>{ru?'Команды':'Commands'} {displayedGraph.nodes.filter(n=>n.executableCheck).length}</span>
        </div>
        {details&&<div className="wf-preflight">
          {problems.map((issue,index)=><button type="button" key={'p'+index} data-tone="error" onClick={()=>{
            if(issue.nodeId)focusNode(issue.nodeId)
            else if(issue.edgeId)select({kind:'edge',id:issue.edgeId})
          }}>{formatWorkflowIssue(issue,displayedGraph,locale)}</button>)}
          {hazards.map(({node,agent,fallback})=><button type="button" key={'h'+node.id} data-tone="warning" onClick={()=>focusNode(node.id)}>
            {ru?`«${node.label}»: маршрут может обойти «${agent.label}». Без результата ${fallback==='block'?'выбирается BLOCK':'запуск остановится'}.`:
              `${node.label}: a path bypasses ${agent.label}. Without a result, ${fallback==='block'?'BLOCK is selected':'the run stops'}.`}
          </button>)}
          <input type="search" value={query} onChange={e=>filter(e.target.value)} aria-label={ru?'Найти шаг':'Find step'} placeholder={ru?'Перейти к шагу…':'Go to step…'}/>
          {displayedGraph.nodes.filter(n=>(n.label+' '+n.id).toLowerCase().includes(query.trim().toLowerCase())).map(n=>
            <button key={n.id} type="button" onClick={()=>focusNode(n.id)}>{text.kinds[n.kind]} · {n.label||labels.unnamed}</button>)}
        </div>}
        {revision && <div className="wf-revision-export">
          <RevisionExport key={revision.id} request={{ kind: 'workflow', revisionId: revision.id }} />
        </div>}
        {notice && (
          <div className={`wf-notice wf-notice--${notice.kind}`} role={notice.kind === 'error' ? 'alert' : 'status'}>
            {notice.lines.length === 1 ? notice.lines[0] : <ul>{notice.lines.map((line, index) => <li key={`${index}-${line}`}>{line}</li>)}</ul>}
          </div>
        )}
        <div className="wf-canvas" ref={canvas}>
          <WorkflowCanvas
            revisions={revisions}
            issues={issues}
            key={revision?.id ?? 'draft'}
            graph={displayedGraph}
            readOnly={revision !== undefined||busy}
            selection={selection}
            onSelect={select}
            onPositions={(positions) => edit((draft) => ({
              ...draft,
              nodes: draft.nodes.map((node) => {
                const position = positions.get(node.id)
                return position ? { ...node, position } : node
              }),
            }),'drag:'+Array.from(positions.keys()).sort().join(','))}
            onConnect={connect}
            onRetargetReview={(reviewerId, reworkNodeId) => edit(draft => ({
              ...draft,
              nodes: draft.nodes.map(node => node.id === reviewerId && node.reviewRetry
                ? { ...node, reviewRetry: { ...node.reviewRetry, reworkNodeId } } : node),
            }))}
            onReady={(instance) => { flow.current = instance }}
          />
        </div>
        <footer className="wf-editor-footer">
          <span>{labels.nodes} <strong>{displayedGraph.nodes.length}</strong></span>
          <span>{labels.edges} <strong>{displayedGraph.edges.length}</strong></span>
        </footer>
      </div>
      {inspectorHost === undefined ? inspector : inspectorHost && createPortal(inspector, inspectorHost)}
    </section>
  )
}

export function WorkflowsScreen({ workflows, onChange, revisions, inspectorHost }: WorkflowsScreenProps) {
  return <WorkflowLibrary
    workflows={workflows} revisions={revisions} inspectorHost={inspectorHost}
    onCreate={async (entry) => { onChange([...workflows, entry]); return entry }}
    onSave={async (entry, draft, publish) => {
      const number = (entry.revisions.at(-1)?.number ?? 0) + 1
      const saved = { ...entry, draft, revisions: publish ? [...entry.revisions, { number, graph: structuredClone(draft) }] : entry.revisions }
      onChange(workflows.map(item => item.id === saved.id ? saved : item))
      return saved
    }}
  />
}

interface WorkflowLibraryProps<W extends WorkflowEntry> {
  onLaunch?: WorkflowEditorProps['onLaunch']
  workspace?: [WorkflowWorkspace, React.Dispatch<React.SetStateAction<WorkflowWorkspace>>]
  workflows: readonly W[]
  onCreate(entry: MockWorkflow): Promise<W>
  onSave(workflow: W, graph: WorkflowGraph, publish: boolean, baseVersion?: number): Promise<W>
  onPublish?(saved: W): Promise<W>
  onOpenRevision?(id: string): Promise<WorkflowRevision>
  revisions: readonly AgentRevision[]
  inspectorHost?: HTMLElement | null
  loading?: boolean
  error?: string
  onRefresh?(): void
}

export function WorkflowLibrary<W extends WorkflowEntry>({ workflows, workspace, onCreate, onSave, onPublish, onOpenRevision, onLaunch, revisions, inspectorHost, loading, error, onRefresh }: WorkflowLibraryProps<W>) {
  const { locale } = useInterfaceLocale()
  const text = workflowEditorMessages[locale]
  const labels = text.library
  const local = useState<WorkflowWorkspace>({ working: {} })
  const [{ selectedId, working }, setWorkspace] = workspace ?? local
  const setSelectedId = (id: string) => setWorkspace(state => ({ ...state, selectedId: id }))
  const [createError, setCreateError] = useState<string>()
  const [creating, setCreating] = useState(false)
  const [reset, setReset] = useState(0)
  const createRequest = useRef(false)
  const workflow = workflows.find((entry) => entry.id === selectedId) ?? workflows[0]

  async function create() {
    if (createRequest.current) return
    createRequest.current = true
    setCreating(true)
    setCreateError(undefined)
    const names = new Set(workflows.map((entry) => (working[entry.id]?.graph ?? entry.draft).name))
    let number = workflows.length + 1
    while (names.has(`Схема ${number}`)) number++
    const next = newWorkflow(`Схема ${number}`)
    try { setSelectedId((await onCreate(next)).id) }
    catch (failure) { setCreateError(failure instanceof Error ? failure.message : labels.createError) }
    finally { createRequest.current = false; setCreating(false) }
  }

  const rail = (
    <aside className="wf-rail" aria-label={labels.region}>
      <header className="wf-rail-heading">
        <h2>{labels.title}</h2>
        <Button className="button button-small" variant="default" disabled={creating || loading} onClick={() => { void create() }}>＋ {labels.new}</Button>
        {(createError ?? error) && <p className="error-text" role="alert">{createError ?? error}</p>}
        {workspace?.[0].restoreError && <p className="error-text" role="alert">{locale === 'ru'
          ? 'Не все локальные копии удалось восстановить.' : 'Some local drafts could not be restored.'}</p>}
        {workspace?.[0].storageError && <p className="error-text" role="alert">{locale === 'ru'
          ? 'Ошибка автосохранения. Сохраните черновик вручную.' : 'Autosave failed. Save the draft manually.'}</p>}
        {error && onRefresh && <Button className="button button-small" variant="default" onClick={onRefresh}>{labels.refresh}</Button>}
      </header>
      <ul className="wf-library-list">
        {workflows.map((entry) => {
          const revision = entry.revisions.at(-1)
          return (
            <li key={entry.id}>
              <button type="button" className="wf-library-entry" aria-current={entry.id === workflow?.id || undefined} onClick={() => setSelectedId(entry.id)}>
                <span className="wf-library-symbol"><Icon name="flow"/></span>
                <span className="wf-library-name">
                  <strong>{(working[entry.id]?.graph ?? entry.draft).name || text.unnamed}</strong>
                  {working[entry.id] && <span>{text.editor.changed}</span>}
                  <span>{revision ? labels.revision(revision.number) : labels.draft}</span>
                </span>
              </button>
            </li>
          )
        })}
      </ul>
    </aside>
  )

  if (!workflow) return <section className="workflows-screen workflows-screen--docked" aria-label={text.editor.region}>
    {rail}<div className="wf-empty"><h1>{loading ? labels.loading : labels.empty}</h1></div>
  </section>

  const current = working[workflow.id]
  function clearDraft(graph: WorkflowGraph, copyId?: string) {
    setWorkspace(previous => {
      if (previous.working[workflow.id]?.graph !== graph) return previous
      const next = { ...previous.working }
      delete next[workflow.id]
      return { ...previous, working: next, selectedId: copyId && previous.selectedId === workflow.id ? copyId : previous.selectedId }
    })
  }
  return (
    <WorkflowEditor
      key={workflow.id + ':' + reset}
      recovery={workspace && current?.baseVersion !== undefined ? {
        baseVersion: current.baseVersion,
        restored: Boolean(current.restored),
        storageError: Boolean(workspace[0].storageError),
        onDiscard: () => { clearDraft(current.graph); setReset(n => n + 1) },
        onCopy: async id => {
          const suffix = locale === 'ru' ? ' — копия' : ' — copy'
          const name = (current.graph.name.trim() || text.unnamed).slice(0, 80 - suffix.length).replace(/[\uD800-\uDBFF]$/u, '') + suffix
          const saved = await onCreate({ id, draft: { ...current.graph, name }, revisions: [] })
          clearDraft(current.graph, saved.id)
        },
      } : undefined}
      workflow={workflow}
      graph={working[workflow.id]?.graph ?? workflow.draft}
      revisions={revisions}
      inspectorHost={inspectorHost}
      rail={rail}
      onEdit={(update) => setWorkspace(previous => {
        const draft = previous.working[workflow.id]
        const graph = update(draft?.graph ?? workflow.draft)
        const working = { ...previous.working }
        if (graph === workflow.draft) delete working[workflow.id]
        else working[workflow.id] = { graph, baseVersion: draft?.baseVersion ?? workflow.draftVersion }
        return { ...previous, selectedId: workflow.id, working }
      })}
      onOpenRevision={onOpenRevision}
      onLaunch={onLaunch}
      onSave={async (graph, publish) => {
        const saved = await onSave(workflow, graph, publish, working[workflow.id]?.baseVersion).catch(failure => {
          onRefresh?.()
          throw failure
        })
        // Core commits the draft before publication. Keep the acknowledged
        // version even if publishing fails, without dropping subsequent edits.
        clearDraft(graph)
        return publish && onPublish ? onPublish(saved) : saved
      }}
    />
  )
}
