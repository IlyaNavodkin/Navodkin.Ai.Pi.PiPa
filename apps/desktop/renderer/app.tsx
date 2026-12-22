import {confirmsAgents} from '../../../packages/contracts/workflow-proposal'
import {useProposals,ProposalProvider} from './workflows/chat-proposals'
import {About} from './ui/about'
import {withPaths,type DraftFile} from './attachment-chip'
import {OpenCapture} from './ui/browser-capture-card'
import type {BrowserCapture} from '../../../packages/contracts/browser-capture'
import {forgetMark} from './browser-selection'
import {inSettings,useWorkspaceHistory} from './workspace-history'
import {useProjectList} from './use-project-list'
import type {ChatImage} from '../../../packages/contracts/chat-image'
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react'
import { CHAT_PROJECT_TOOLS, BROWSER_INPUT_CAPABILITY, BROWSER_TOOL_CAPABILITY } from '../../../packages/contracts'
import type { BrowserAnnotation } from '../../../packages/contracts/browser'
import { MAX_ATTACHED_FILES } from '../../../packages/contracts/files'
import type { AgentDefinition, AgentSettings, Conversation, ConversationForkResult, ConversationMode, DesktopValue, PiModel, Project, Snapshot, Turn } from '../../../packages/contracts'
import type { DesktopWindowBridge } from '../preload/types'
import { AgentChatPicker } from './agent-chat-picker'
import { appMessages } from './app-messages'
import { createDraftAgent } from './agents/agent-config'
import {useChatPages} from './use-chat-pages'
import { Chat, type ChatForkState } from './chat'
import { chatMessages } from './chat-messages'
import { useInterfaceLocale } from './locale-provider'
import { Sidebar, type WorkspaceScreen,type NavTab } from './sidebar'
import {useWorkspaceSessions} from './workspace-session-source'
import {SessionTitle} from './ui/session-title'
import {projectChatRows,shelfKey} from './ui/session-order'
import type {WorkflowRunSummary} from '../../../packages/contracts/workflow-run'
import { useWorkflowWorkspace } from './workflows/workflow-drafts'
import type { ChatRowPresentation } from './project-chat-list'
import { chatAttention, chatExecution, firstUnread, markViewed, readMarks, READ_KEY, runAttention, type ReadMarks } from './ui/workbench-state'
import { WorkspaceLayout } from './workspace-layout'
import { ContextPreview } from './workspace-preview'
import { NoticeCenter } from './notifications'
import { WorkflowExamples } from './workflow-examples'
import { WorkspaceSettings } from './workspace-settings'
import { useComponentCheck } from './components-check'
import {ChatMemory} from './chat-memory'
import { initialWorkspace, updateWorkspace } from './workspace-state'

declare global {
  interface Window { piPa: DesktopWindowBridge }
}

function ipcError(error: unknown): string {
  if (!(error instanceof Error)) return 'Команда не выполнена.'
  return error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

function forkResult(value: DesktopValue): ConversationForkResult {
  if ('status' in value) {
    if (value.status === 'succeeded' && 'conversation' in value) return value
    if ((value.status === 'failed' || value.status === 'unknown') && !('id' in value) && 'error' in value &&
        typeof value.error === 'string') return { status: value.status, error: value.error }
  }
  throw new Error('Некорректный результат ветвления.')
}

const Insights = lazy(() => import('./insights.js').then(module => ({ default: module.Insights })))
const ProductionAgentsScreen = lazy(() => import('./agents/agents-screen.js').then(module => ({ default: module.ProductionAgentsScreen })))
const ProductionWorkflows = lazy(() => import('./workflows/production-workflows.js').then(module => ({ default: module.ProductionWorkflows })))
const WorkflowRuns = lazy(() => import('./workflows/workflow-run-screens.js').then(module => ({ default: module.WorkflowRuns })))
const WorkflowApprovals = lazy(() => import('./workflows/workflow-run-screens.js').then(module => ({ default: module.WorkflowApprovals })))
const ProjectWorktreeDialog = lazy(() => import('./project-worktree.js').then(module => ({ default: module.ProjectWorktreeDialog })))



function useAgentCatalog(connected: boolean) {
  const [agents, setAgents] = useState<AgentDefinition[]>([])
  const [loadingAgents, setLoadingAgents] = useState(false)
  const [agentsError, setAgentsError] = useState<string>()
  const [models, setModels] = useState<PiModel[]>([])
  const [loadingModels, setLoadingModels] = useState(true)
  const [modelsError, setModelsError] = useState<string>()
  const requestedModels = useRef<'idle'|'loading'|'done'>('idle')

  const refreshAgents = useCallback(async () => {
    setLoadingAgents(true)
    setAgentsError(undefined)
    try {
      const { agents } = await window.piPa.request({ type: 'agent.list' }) as { agents: AgentDefinition[] }
      setAgents(agents)
    } catch (failure) { setAgentsError(ipcError(failure)) }
    finally { setLoadingAgents(false) }
  }, [])

  const refreshModels = useCallback(async () => {
    if (requestedModels.current === 'loading') return
    requestedModels.current = 'loading'
    setLoadingModels(true)
    setModelsError(undefined)
    try {
      const { models } = await window.piPa.request({ type: 'pi.models.list' }) as { models: PiModel[] }
      setModels(models)
    } catch (failure) { setModelsError(ipcError(failure)) }
    finally { requestedModels.current = 'done'; setLoadingModels(false) }
  }, [])

  const ensureModels = useCallback(() => {
    if (requestedModels.current === 'idle') void refreshModels()
  }, [refreshModels])

  useEffect(() => {
    if (connected) void refreshAgents()
  }, [connected, refreshAgents])
  useEffect(() => {
    if (connected) ensureModels()
  }, [connected, ensureModels])

  function apply(agent: AgentDefinition): AgentDefinition {
    setAgents(current => {
      const previous = current.find(item => item.id === agent.id)
      if (!previous) return [...current, agent]
      if (previous.draftVersion > agent.draftVersion || previous.revisions.length > agent.revisions.length) return current
      return current.map(item => item.id === agent.id ? agent : item)
    })
    return agent
  }

  async function save(id: string, expectedVersion: number, settings: AgentSettings) {
    return apply(await window.piPa.request({ type: 'agent.save', id, expectedVersion, settings }) as AgentDefinition)
  }

  async function publish(id: string, expectedVersion: number) {
    return apply(await window.piPa.request({ type: 'agent.publish', id, expectedVersion }) as AgentDefinition)
  }

  return { agents, models, loadingAgents, loadingModels, agentsError, modelsError, refreshAgents, refreshModels, ensureModels, save, publish }
}

export function App() {
  const { locale, text } = useInterfaceLocale()
  const labels = appMessages[locale]
  useEffect(()=>{void window.piPa?.setInterfaceLocale?.(locale).catch(()=>undefined)},[locale])
  const [screen, setScreen] = useState<WorkspaceScreen>('chats')
  const [storage,setStorage]=useState<{id?:string}>()
  function showStorage(id?:string){selectScreen('settings');setStorage({id})}
  const [readingPosition,setReadingPosition]=useState<{chatId:string;top:number}>()
  const [runTarget, setRunTarget] = useState<{ projectId: string; runId: string; chatId?: string }>()
  const [navTab,setNavTab]=useState<NavTab>(()=>{try{return localStorage.getItem('pipa.ui.sessions.v1')==='runs'?'runs':'chats'}catch{return 'chats'}})
  useEffect(()=>{try{localStorage.setItem('pipa.ui.sessions.v1',navTab)}catch{/* continue with the live choice */}},[navTab])
  const [seen, setSeen] = useState<ReadMarks>(() => { try { return readMarks(localStorage.getItem(READ_KEY)) } catch { return {} } })
  useEffect(() => { try { localStorage.setItem(READ_KEY, JSON.stringify(seen)) } catch { /* marks remain local to the live UI */ } }, [seen])
  const [agentChatError, setAgentChatError] = useState<string | null>(null)
  const [selectedAgent,setSelectedAgent]=useState<string>()
  const agentEdits=useState<Record<string,AgentSettings>>({})
  const workflowWorkspace = useWorkflowWorkspace()
  const [agentPicker, setAgentPicker] = useState<{revisionId?:string}>()
  const [aboutOpen,setAboutOpen]=useState(false)
  const agentPickerOpen=agentPicker!==undefined
  function showAgentPicker(revisionId?:string){
    navigationEpoch.current++
    setAgentChatError(null)
    setAgentPicker({revisionId})
  }
  const [worktreeSource, setWorktreeSource] = useState<{ project: Project; epoch: number }>()
  const [inspectorHost, setInspectorHost] = useState<HTMLDivElement | null>(null)
  const [workspace, update] = useReducer(updateWorkspace, initialWorkspace)
  const [fileChanges, setFileChanges] = useState<Record<string, number>>({})
  const projectList = useProjectList(workspace.snapshot.projects)
  const [historyTarget, setHistoryTarget] = useState<{ turnId: string; key: number }>()
  const [fileOpenRequest,setFileOpenRequest]=useState<{projectId:string;sequence:number;segments?:string[];capture?:BrowserCapture}>()
  const [browserRequest, setBrowserRequest] = useState<{ conversationId: string; sequence: number;source?:BrowserAnnotation }>()
  const [phase, setPhase] = useState<'loading' | 'ready' | 'unavailable'>('loading')
  const [reload, setReload] = useState(0)
  const [lostConnection, setLostConnection] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [navigationBusy, setNavigationBusy] = useState(false)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [annotations, setAnnotations] = useState<Record<string, BrowserAnnotation[]>>({})
  const [attachments, setAttachments] = useState<Record<string, DraftFile[]>>({})
  const [images,setImages] = useState<Record<string,ChatImage|undefined>>({})
  type Preference = {model:string;thinking:string;retry?:true}
  const preferences = useRef(new Map<string,Preference>())
  const [savingConfigs, setSavingConfigs] = useState<Record<string,Preference>>({})
  const [submitting, setSubmitting] = useState(false)
  const [aborting, setAborting] = useState(false)
  const [forks, setForks] = useState<Record<string, ChatForkState | undefined>>({})
  const activeForks = useRef(new Set<string>())
  const navigationEpoch = useRef(0)
  const browserRequestSequence = useRef(0)
  const sending = useRef(false)

  useEffect(() => {
    let active = true
    const bridge = window.piPa
    if (bridge === undefined) {
      setError('Не удалось подключить интерфейс Electron.')
      setLostConnection(true)
      setPhase('unavailable')
      return
    }

    const offEvent = bridge.onEvent(event => {
      update({ type: 'event', event })
      if (event.type !== 'turn') return
      const { turn } = event
      const tool = turn.activity?.tools.at(-1)
      if (!tool || tool.status === 'running' || !(CHAT_PROJECT_TOOLS as readonly string[]).includes(tool.name)) return
      const stamp = tool.occurredAt ?? turn.historySeq
      if (stamp) setFileChanges(changes => changes[turn.conversationId] === stamp ? changes : { ...changes, [turn.conversationId]: stamp })
    })
    const offFailure = bridge.onFailure((message) => {
      setError(message)
      setLostConnection(true)
      setPhase('unavailable')
    })

    void bridge.request({type:'snapshot',view:'shell'}).then((snapshot) => {
      if (!active) return
      update({ type: 'snapshot', snapshot: snapshot as Snapshot,refreshSettings:reload>0 })
      setPhase((previous) => previous === 'loading' ? 'ready' : previous)
    }).catch((failure) => {
      if (!active) return
      setError(ipcError(failure))
      setPhase('unavailable')
    })

    return () => {
      active = false
      offEvent()
      offFailure()
    }
  }, [reload])

  const connected = phase === 'ready'
  const sessions=useWorkspaceSessions(connected)
  const shelf=useMemo(()=>new Map(sessions.state.entries.map(item=>[shelfKey(item.kind,item.id),item])),[sessions.state.entries])
  const openRun=sessions.state.runs.find(run=>run.id===runTarget?.runId&&run.projectId===runTarget?.projectId)
  useEffect(()=>{
    if(screen!=='runs'||!openRun)return
    const id=openRun.id,key=runAttention(openRun)
    const mark=()=>{if(!document.hidden&&document.hasFocus())setSeen(current=>markViewed(current,shelfKey('run',id),key))}
    mark();window.addEventListener('focus',mark)
    return()=>window.removeEventListener('focus',mark)
  },[screen,openRun])
  const {projects, conversations, turns, modeChanges}=workspace.snapshot
  const project = projectList.project
  const projectChats = conversations.filter((chat) => chat.projectId === project?.id)
  const conversation = projectChats.find((item) => item.id === projectList.conversationId) ??
    projectChats.find(item=>!item.managedWorkflowRunId&&!item.managedSubagentId)
  const conversationId = conversation?.id
  const menuChats=useMemo(()=>project ? projectChatRows(conversations,project.id,shelf,conversationId) : [],
    [conversations,project,shelf,conversationId])
  const liveTurns=useMemo(()=>turns.filter(turn=>turn.conversationId===conversationId),[turns,conversationId])
  const liveModes=useMemo(()=>modeChanges?.filter(change=>change.conversationId===conversationId)??[],[modeChanges,conversationId])
  const pages=useChatPages(connected&&!storage?conversationId:undefined,historyTarget?.turnId,liveTurns,liveModes)
  const chatTurns=pages.turns
  const chatModeChanges=pages.modes
  const draftKey = conversationId ?? project?.id
  const draft = draftKey ? drafts[draftKey] ?? '' : ''
  const chatAnnotations = conversationId === undefined ? [] : annotations[conversationId] ?? []
  const chatFiles = draftKey ? attachments[draftKey] ?? [] : []
  const chatImage = draftKey ? images[draftKey] : undefined
  const turnsByChat = useMemo(() => {
    const map = new Map<string, Turn[]>()
    for (const turn of turns) { const list = map.get(turn.conversationId) ?? []; list.push(turn); map.set(turn.conversationId, list) }
    return map
  }, [turns])
  const readKey = conversationId && 'chat:' + conversationId
  const stamp = chatAttention(chatTurns)
  const unreadTurn = firstUnread(chatTurns, readKey ? seen[readKey] : undefined)
  const markLatest = useCallback(() => {
    if (readKey && stamp && screen === 'chats' && !document.hidden && document.hasFocus()) {
      setSeen(current => markViewed(current,readKey,stamp))
    }
  }, [readKey,stamp,screen])
  const chatBadges = useMemo(() => {
    const pending = new Set(sessions.state.questions?.filter(q=>q.status==='pending').map(q=>q.conversationId))
    const terms = locale === 'ru' ? {active:'В работе',waiting:'Ждёт пользователя',stopped:'Остановлен',done:'Готово',error:'Ошибка',quiet:'Не начат',unread:'Непрочитано'}
      : {active:'Running',waiting:'Waiting for you',stopped:'Stopped',done:'Done',error:'Failed',quiet:'Idle',unread:'Unread'}
    const data=new Map<string,ChatRowPresentation>()
    for (const chat of conversations) {
      const items=turnsByChat.get(chat.id)??[], tone=chatExecution(chat,items,pending.has(chat.id)), token=chatAttention(items)
      data.set(chat.id,{tone,label:terms[tone],...(token&&seen['chat:'+chat.id]!==token?{unread:terms.unread}:{})})
    }
    return data
  }, [turnsByChat,sessions.state.questions,conversations,seen,locale])
  const catalog = useAgentCatalog(connected)
  const components = useComponentCheck(connected, catalog, () => selectScreen('settings'))
  const actualRevisions = useMemo(() => catalog.agents.flatMap(agent => [...agent.revisions].reverse()), [catalog.agents])
  const pinnedRevision = actualRevisions.find(revision => revision.id === conversation?.agentRevisionId)
  const canAttachFile = connected && project && !navigationBusy && !submitting && !conversation?.managedWorkflowRunId && !conversation?.managedSubagentId && !conversation?.runtimeBlocked &&
    !conversation?.queueRecovery && !conversation?.rewindRecovery

  const visits=useWorkspaceHistory({
    screen,tab:navTab,projectId:project?.id,storage,run:screen==='runs'?runTarget:undefined,
    chatId:screen==='chats'?conversationId:undefined,turnId:screen==='chats'?historyTarget?.turnId:undefined,
  },item=>{
    if(item.projectId && !projectList.visible.some(p=>p.id===item.projectId))return false
    if(item.screen==='chats'&&!item.projectId&&project)return false
    if(item.screen==='chats'&&!item.chatId&&conversations.some(c=>
      c.projectId===item.projectId&&!c.managedWorkflowRunId&&!c.managedSubagentId))return false
    if(item.chatId && !conversations.some(c=>c.id===item.chatId&&c.projectId===item.projectId))return false
    if(item.storage?.id && !conversations.some(c=>c.id===item.storage?.id))return false
    if(item.run && !sessions.state.runs.some(run=>run.id===item.run?.runId && run.projectId===item.projectId))return false
    return true
  },item=>{
    navigationEpoch.current++
    setWorktreeSource(undefined)
    setBrowserRequest(undefined)
    setFileOpenRequest(undefined)
    if(item.projectId)projectList.select(item.projectId,item.chatId)
    setHistoryTarget(item.turnId?{turnId:item.turnId,key:navigationEpoch.current}:undefined)
    setReadingPosition(item.chatId&&item.scrollTop!==undefined?{chatId:item.chatId,top:item.scrollTop}:undefined)
    setStorage(item.storage)
    setRunTarget(item.run)
    setNavTab(item.tab)
    setScreen(item.screen)
  })
  const exitSettings=visits.exitSettings??(()=>selectScreen('chats'))

  function selectScreen(next: WorkspaceScreen) {
    visits.remember()
    setReadingPosition(undefined)
    setStorage(undefined)
    navigationEpoch.current++
    setWorktreeSource(undefined)
    setRunTarget(undefined)
    setBrowserRequest(undefined)
    setScreen(next)
    if(next==='runs')setNavTab('runs')
    if(next==='chats')setNavTab('chats')
  }

  function selectConversation(projectId: string, conversationId?: string, turnId?: string) {
    visits.remember()
    setReadingPosition(undefined)
    setStorage(undefined)
    navigationEpoch.current++
    setWorktreeSource(undefined)
    setRunTarget(undefined)
    setBrowserRequest(undefined)
    setFileOpenRequest(undefined)
    projectList.select(projectId, conversationId)
    setHistoryTarget(previous => turnId ? { turnId, key: (previous?.key ?? 0) + 1 } : undefined)
    setNavTab('chats')
    setScreen('chats')
  }

  async function openProject(folderName?: string): Promise<boolean> {
    setNavigationBusy(true)
    let root: string | null = null
    try {
      root = await window.piPa.selectProject(locale, folderName)
      if (root === null) return false
      const created = await window.piPa.request({ type: 'project.create', root }) as Project
      update({ type: 'project', project: created })
      setError(null)
      selectConversation(created.id)
      return true
    } catch (failure) {
      if (folderName && root) throw new Error((locale === 'ru'
        ? 'Папка создана. Откройте её через «Открыть папку». '
        : 'Folder created. Use Open folder to open it. ') + root + ' · ' + ipcError(failure))
      throw failure
    } finally {
      setNavigationBusy(false)
    }
  }

  async function rename(kind: 'project' | 'chat', id: string, title: string) {
    const saved = await window.piPa.request({ type: 'workspace.rename', kind, id, title })
    if (kind === 'project') update({ type: 'project', project: saved as Project })
    else update({ type: 'conversation', conversation: saved as Conversation })
  }

  async function openCreatedWorktree(projectId: string, epoch: number): Promise<void> {
    const snapshot = await window.piPa.request({type:'snapshot',view:'shell'})
    if (!('projects' in snapshot)) throw new Error('Worktree workspace snapshot is missing')
    const created = snapshot.projects.find(item => item.id === projectId)
    if (!created) throw new Error('Created worktree project is missing')
    update({ type: 'snapshot', snapshot })
    update({ type: 'project', project: created })
    if (epoch === navigationEpoch.current) selectConversation(created.id)
  }

  const creatingChat = useRef(false)
  async function newChat(agentRevisionId?: string, mode: ConversationMode = 'work'): Promise<string | undefined> {
    if (!project || navigationBusy || creatingChat.current) return
    creatingChat.current = true
    const epoch = ++navigationEpoch.current
    setNavigationBusy(true)
    setError(null)
    setAgentChatError(null)
    try {
      const created = await window.piPa.request({
        type: 'conversation.create', projectId: project.id, mode, ...(agentRevisionId ? { agentRevisionId } : {}),
      }) as Conversation
      update({ type: 'conversation', conversation: created })
      if (!conversationId) setDrafts(previous => {
        const { [project.id]: text, ...rest } = previous
        return text ? { ...rest, [created.id]: text } : previous
      })
      if (!conversationId) setAttachments(previous => {
        const { [project.id]: files, ...rest } = previous
        return files ? { ...rest, [created.id]: files } : previous
      })
      if (!conversationId) setImages(previous => {
        const { [project.id]: image, ...rest } = previous
        return image ? { ...rest, [created.id]: image } : previous
      })
      if (epoch === navigationEpoch.current) selectConversation(project.id, created.id)
      setAgentPicker(undefined)
      return created.id
    } catch (failure) {
      if (agentRevisionId && agentPickerOpen) setAgentChatError(ipcError(failure))
      else setError(ipcError(failure))
    } finally {
      creatingChat.current = false
      setNavigationBusy(false)
    }
  }

  async function sendMessage(): Promise<void> {
    const message = withPaths(draft,chatFiles)
    const snapshots = chatFiles.filter(item=>!item.reference)
    if (!connected || !project || (conversationId && preferences.current.has(conversationId)) || conversation?.managedWorkflowRunId || conversation?.managedSubagentId ||
        conversation?.queueRecovery || conversation?.runtimeBlocked || conversation?.rewindRecovery ||
        message.trim().length === 0 || sending.current || creatingChat.current || (conversationId && forkLocks(conversationId))) return
    if(chatAnnotations.some(a=>!a.mark&&!a.note.trim())){setError(locale==='ru'?'Заполните или удалите пустую аннотацию.':'Fill in or remove the empty annotation.');return}
    sending.current = true
    setSubmitting(true)
    setError(null)
    try {
      const target = conversationId ?? await newChat()
      if (!target) return
      const approval=conversationId&&conversation?.mode!=='ask'&&!chatAnnotations.length&&!chatFiles.length&&!chatImage&&
        confirmsAgents(message)?proposals.approval:undefined
      const request = {
        type: 'turn.send' as const,
        ...(approval?{agentApproval:approval}:{}),
        conversationId: target,
        requestId: crypto.randomUUID(),
        message,
        ...(chatAnnotations.length ? { annotations: chatAnnotations.map(a=>({...a,note:a.note.trim()})) } : {}),
        ...(snapshots.length ? { fileAttachments: snapshots } : {}),
        ...(chatImage ? { image:chatImage } : {}),
      }
      await window.piPa.request(request)
      if(approval)void proposals.published(target).catch(e=>setError(ipcError(e)))
      setDrafts((existing) => existing[target] === draft ? { ...existing, [target]: '' } : existing)
      setAttachments(existing => ({ ...existing, [target]: (existing[target] ?? []).filter(item => !chatFiles.includes(item)) }))
      if(chatImage)setImages(existing=>existing[target]===chatImage?{...existing,[target]:undefined}:existing)
      if (!conversationId) return
      for(const annotation of chatAnnotations)forgetMark(annotation.mark)
      setAnnotations(existing => ({ ...existing, [conversationId]: (existing[conversationId] ?? []).filter(item => !chatAnnotations.includes(item)) }))
    } catch (failure) {
      setError(ipcError(failure))
    } finally {
      sending.current = false
      setSubmitting(false)
    }
  }

  function attachFile(file: DraftFile) {
    if (!draftKey || !canAttachFile || file.projectId !== project?.id) return
    setAttachments(previous => {
      const current = previous[draftKey] ?? []
      const path = file.segments.join('/')
      const index = current.findIndex(candidate => candidate.local === file.local && candidate.segments.join('/') === path)
      if (index >= 0) return { ...previous, [draftKey]: current.map((candidate, at) => at === index ? file : candidate) }
      if (current.length >= MAX_ATTACHED_FILES) return previous
      return { ...previous, [draftKey]: [...current, file] }
    })
  }

  async function abortTurn(turnId: string, onlyQueued?: true): Promise<void> {
    if (!connected || conversationId === undefined || conversation?.managedWorkflowRunId || conversation?.managedSubagentId || aborting) return
    setAborting(true)
    setError(null)
    try {
      await window.piPa.request({ type: 'turn.abort', conversationId, turnId, onlyQueued })
    } catch (failure) {
      setError(ipcError(failure))
    } finally {
      setAborting(false)
    }
  }

  async function changeChatMode(conversationId: string, expectedVersion: number, mode: ConversationMode): Promise<void> {
    if (forkLocks(conversationId)) throw new Error(labels.forkPending)
    try {
      const saved = await window.piPa.request({ type: 'conversation.mode', conversationId, expectedVersion, mode }) as Conversation
      update({ type: 'conversation', conversation: saved })
    } catch (failure) {
      throw new Error(ipcError(failure), { cause: failure })
    }
  }

  async function saveChatConfig(conversationId: string, expectedVersion: number, model: string, thinking: string, retry?: true) {
    const queue = preferences.current
    const writing = queue.has(conversationId)
    const choice = {model,thinking,retry}
    queue.set(conversationId,choice)
    setSavingConfigs(current=>({...current,[conversationId]:choice}))
    if(writing)return
    try {
      // Only the latest choice matters, but it must use the version returned by Core.
      while(queue.has(conversationId)){
        if(forkLocks(conversationId))throw new Error(labels.forkPending)
        const next=queue.get(conversationId)!
        const saved=await window.piPa.request({type:'conversation.config',conversationId,expectedVersion,
          model:next.model,thinking:next.thinking,...(next.retry?{retry:true as const}:{})}) as Conversation
        update({type:'conversation',conversation:saved})
        const last=queue.get(conversationId)!
        if(!saved.config || last===next || (last.model===saved.config.model && last.thinking===saved.config.thinking))break
        expectedVersion=saved.config.version
      }
    } catch (failure) {
      setError(ipcError(failure))
    } finally {
      queue.delete(conversationId)
      setSavingConfigs(current=>{const {[conversationId]:done,...rest}=current;return rest})
    }
  }

  async function compactConversation(conversationId: string): Promise<void> {
    if (forkLocks(conversationId)) throw new Error(labels.forkPending)
    try {
      await window.piPa.request({ type: 'conversation.compact', conversationId, requestId: crypto.randomUUID() })
    } catch (failure) {
      throw new Error(ipcError(failure), { cause: failure })
    }
  }

  function forkLocks(id: string): boolean {
    return activeForks.current.has(id) || forks[id]?.status === 'retry'
  }

  function reportFork(id: string, state: ChatForkState | undefined) {
    setForks(current => ({ ...current, [id]: state }))
  }

  async function forkConversation(source: Conversation): Promise<void> {
    const previous = forks[source.id]
    if (!connected || activeForks.current.has(source.id) || previous?.status === 'unknown') return
    const epoch = navigationEpoch.current
    activeForks.current.add(source.id)
    reportFork(source.id, { status: 'pending', action: previous?.status === 'ready' ? 'open' : 'create' })
    try {
      let branch: Conversation
      if (previous?.status === 'ready') branch = previous.conversation
      else {
        const requestId = previous?.status === 'retry' ? previous.requestId : crypto.randomUUID()
        let result: ConversationForkResult
        try {
          result = forkResult(await window.piPa.request({ type: 'conversation.fork', conversationId: source.id, requestId }))
        } catch {
          reportFork(source.id, { status: 'retry', requestId, error: labels.forkUnknown })
          return
        }
        if (result.status !== 'succeeded') {
          reportFork(source.id, { status: result.status, error: result.error })
          return
        }
        branch = result.conversation
      }

      try {
        const snapshot = await window.piPa.request({type:'snapshot',view:'shell'})
        if (!('conversations' in snapshot) || branch.projectId !== source.projectId ||
            !snapshot.conversations.some(item => item.id === branch.id && item.projectId === source.projectId)) {
          throw new Error(labels.forkMissing)
        }
        update({ type: 'snapshot', snapshot })
        if (epoch === navigationEpoch.current) {
          reportFork(source.id, undefined)
          reportFork(branch.id, { status: 'opened' })
          selectConversation(branch.projectId, branch.id)
        } else reportFork(source.id, { status: 'ready', conversation: branch })
      } catch {
        reportFork(source.id, { status: 'ready', conversation: branch, error: labels.forkHistoryFailed })
      }
    } finally { activeForks.current.delete(source.id) }
  }

  function retry(): void {
    setError(null)
    setPhase('loading')
    setReload((count) => count + 1)
  }

  async function openWorkflowChat(projectId: string, chatId: string, turnId?: string): Promise<void> {
    const epoch = ++navigationEpoch.current
    try {
      const snapshot = await window.piPa.request({type:'snapshot',view:'shell'}) as Snapshot
      update({ type: 'snapshot', snapshot })
      if (epoch === navigationEpoch.current) selectConversation(projectId, chatId, turnId)
    } catch (failure) { if (epoch === navigationEpoch.current) setError(ipcError(failure)) }
  }

  function openWorkflowRun(projectId: string, runId: string, chatId?: string) {
    selectConversation(projectId)
    setRunTarget({ projectId, runId, chatId })
    sessions.refresh()
    setNavTab('runs')
    setScreen('runs')
  }

  const managedChat = Boolean(conversation?.managedSubagentId || conversation?.managedWorkflowRunId)
  const workflowBrowser = Boolean(conversation?.managedWorkflowRunId && conversation.workflowBrowser)
  // Human navigation and an explicit annotation still work in Ask; the agent's browser control does not.
  const browserTools = conversation?.mode !== 'ask' && !conversation?.managedSubagentId && (!managedChat || workflowBrowser)
    ? pinnedRevision?.settings.piTools : undefined
  const genericWork=Boolean(conversation&&!conversation.agentRevisionId&&!managedChat&&conversation.mode!=='ask')
  const canBrowse=genericWork||browserTools?.includes(BROWSER_TOOL_CAPABILITY)===true
  const ownerProject=screen==='chats'&&connected&&!managedChat&&canBrowse&&!agentPickerOpen&&!worktreeSource?project?.id:undefined
  const ownerChat=ownerProject?conversationId:undefined
  useLayoutEffect(()=>{
    const bridge=window.piPa
    if(!bridge?.setBrowserOwner)return
    const off=bridge.onRevealBrowser(scope=>{
      if(scope.projectId===ownerProject&&scope.conversationId===ownerChat)
        setBrowserRequest({conversationId:scope.conversationId,sequence:++browserRequestSequence.current})
    })
    void bridge.setBrowserOwner(ownerProject&&ownerChat?{projectId:ownerProject,conversationId:ownerChat}:null).catch(()=>undefined)
    return off
  },[ownerProject,ownerChat])
  const browserOpenRequest = screen === 'chats' && browserRequest?.conversationId === conversationId
    ? browserRequest?.sequence : undefined

  const fileRequest=screen==='chats'&&fileOpenRequest?.projectId===project?.id?fileOpenRequest?.sequence:undefined
  const proposals=useProposals(connected&&screen==='chats'&&!managedChat?conversationId:undefined,project,
    browserRequestSequence,Math.max(browserOpenRequest??0,fileRequest??0),catalog.refreshAgents,id=>{
      workflowWorkspace[1](state=>({...state,selectedId:id}))
      selectScreen('workflows')
    },openWorkflowRun,setError,actualRevisions,message=>{
      if(!draftKey)return
      setDrafts(old=>({...old,[draftKey]:[old[draftKey],message].filter(Boolean).join('\n')}))
      requestAnimationFrame(()=>document.querySelector<HTMLTextAreaElement>('.composer textarea')?.focus())
    })
  const lastChange = projectChats.reduce((latest, chat) => Math.max(latest, fileChanges[chat.id] ?? 0), 0)
  const capture=fileRequest?fileOpenRequest?.capture:undefined
  const context = <ContextPreview capture={capture?.conversationId===conversationId?capture:undefined} closeCapture={()=>setFileOpenRequest(undefined)} project={project} lastChange={lastChange} fileOpenRequest={fileRequest}
        fileSegments={fileRequest ? fileOpenRequest?.segments : undefined}
        browserOpenRequest={browserOpenRequest}
        onAttachFile={canAttachFile ? attachFile : undefined} attachmentsFull={chatFiles.length >= MAX_ATTACHED_FILES} browser={
        screen === 'chats' && project ? {
          projectId: project.id,
          conversationId: conversationId ?? null,
          canBrowse,
          canControl: genericWork||browserTools?.includes(BROWSER_INPUT_CAPABILITY) === true,
          suspended: !!proposals.panel || !!proposals.dialog || aboutOpen || agentPickerOpen || worktreeSource !== undefined,
          source:browserOpenRequest?browserRequest?.source:undefined,
          consumeSource:()=>setBrowserRequest(request=>request?.sequence===browserOpenRequest&&request?{...request,source:undefined}:request),
          onAnnotation: managedChat ? undefined : (...items) => {
            if (!conversationId || items.some(a=>a.projectId!==project.id || a.conversationId !== conversationId)) return
            setAnnotations(existing => (existing[conversationId]?.length??0)+items.length>4?existing:({ ...existing, [conversationId]: [...(existing[conversationId] ?? []), ...items] }))
          },
          remaining:4-chatAnnotations.length,
          annotationsFull: chatAnnotations.length >= 4,
        } : undefined
      } />

  const screenName=storage?(locale==='ru'?'Память чатов':'Chat storage'):text.sidebar.screens[screen]
  const idleTitle=screen==='chats'||screen==='runs'||screen==='workflows'?project?.title??screenName:screenName
  return (
    <ProposalProvider value={proposals.value}>
    <WorkspaceLayout onAbout={()=>setAboutOpen(true)}
      screenName={screenName}
      settingsOpen={inSettings(screen)} editingAgent={screen==='agents'}
      onBack={connected&&!navigationBusy?visits.back:undefined}
      onForward={connected&&!navigationBusy?visits.forward:undefined}
      session={<SessionTitle idleTitle={idleTitle} current={screen==='chats'?conversation:undefined} chats={menuChats}
        allChats={conversations} agents={catalog.agents} questions={sessions.state.questions}
        runs={sessions.state.runs}
        onRun={openWorkflowRun} onRequests={()=>selectScreen('requests')}
        onAgent={id=>{setSelectedAgent(id);selectScreen('agents')}}
        states={chatBadges} onSelect={selectConversation} disabled={!connected||navigationBusy}/>}
      warning={screen !== 'settings' || storage ? components.notice : undefined}
      contextTitle={screen === 'workflows' || proposals.panel ? text.layout.workflowInspector : text.layout.projectContext}
      contextHost={setInspectorHost}
      contextOpenRequest={proposals.sequence || Math.max(browserOpenRequest??0,fileRequest??0)||undefined}
      context={screen === 'workflows' ? undefined : <>
        <div className={proposals.panel?'pp-proposal-context':undefined} style={proposals.panel?undefined:{display:'contents'}}>{context}</div>
        {proposals.panel}
      </>}
      navigation={
        <Sidebar projects={projectList.visible} conversations={conversations} history={turns} attention={chatBadges}
          hiddenProjects={projects.filter(item=>!projectList.visible.includes(item))}
          onRestoreProject={id=>selectConversation(id)}
          pinnedProjects={projectList.pinned} onPinProject={projectList.pin} onRename={rename}
          onMemory={showStorage} memoryOpen={!!storage} onManageStorage={()=>showStorage()}
          onHideProject={id=>{projectList.hide(id);if(project?.id===id){setHistoryTarget(undefined);selectScreen('chats')}}}
          selectedProjectId={project?.id} selectedConversationId={conversationId} selectedRunId={runTarget?.runId}
          questionCount={sessions.state.questions.filter(q=>q.status==='pending').length}
          runs={sessions.state.runs} runError={sessions.state.runError} shelf={shelf} reads={seen}
          tab={navTab} onTab={setNavTab} screen={screen} navigationDisabled={!connected||navigationBusy}
          onExitSettings={exitSettings}
          onSelectScreen={selectScreen} onOpenProject={openProject}
          onSelectProject={id=>{if(navTab==='runs'){visits.remember();projectList.select(id);setRunTarget(undefined)}else selectConversation(id)}}
          onCreateWorktree={project?()=>setWorktreeSource({project,epoch:++navigationEpoch.current}):undefined}
          onNewChat={()=>{void newChat()}}
          onSelectChat={selectConversation} onSelectRun={(run:WorkflowRunSummary)=>{
            setSeen(previous=>markViewed(previous,shelfKey('run',run.id),runAttention(run)));openWorkflowRun(run.projectId,run.id)
          }}
          onRefresh={sessions.refresh} onChange={sessions.change}
          onDeleted={id=>{
            sessions.refresh()
            // Also reconcile a lost reply. Never resend a destructive request.
            void window.piPa.request({type:'snapshot',view:'shell'}).then(result=>{
              const fresh=result as Snapshot
              if(fresh.conversations.some(chat=>chat.id===id))return
              update({type:'deleted',id})
              update({type:'snapshot',snapshot:fresh})
              setHistoryTarget(undefined)
              const omit=<T,>(record:Record<string,T>)=>{const copy={...record};delete copy[id];return copy}
              setDrafts(omit);setImages(omit);setAttachments(omit);setAnnotations(omit)
            }).catch(failure=>setError(String(failure)))
          }}
        />
      }
    >
      {worktreeSource && <Suspense fallback={null}>
        <ProjectWorktreeDialog
          key={worktreeSource.project.id}
          project={worktreeSource.project}
          disabled={!connected}
          onDescribeError={ipcError}
          onClose={() => setWorktreeSource(undefined)}
          onOpenProject={id => openCreatedWorktree(id, worktreeSource.epoch)}
        />
      </Suspense>}
      <About opened={aboutOpen} onClose={()=>setAboutOpen(false)}/>
      {agentPickerOpen && <AgentChatPicker
        initialRevisionId={agentPicker.revisionId}
        projectTitle={project?.title}
        revisions={actualRevisions}
        loading={catalog.loadingAgents}
        error={agentChatError ?? catalog.agentsError}
        busy={navigationBusy}
        onClose={() => setAgentPicker(undefined)}
        onOpenAgents={() => { setAgentPicker(undefined); selectScreen('agents') }}
        onCreate={(revisionId,mode) => { void newChat(revisionId,mode) }}
      />}
      {screen === 'agents' && <div className="catalog-stage">
        <Suspense fallback={<p role="status">{labels.loadingAgents}</p>}>
          <ProductionAgentsScreen
            editsState={agentEdits}
            onStartChat={showAgentPicker}
            agents={catalog.agents} models={catalog.models} selection={[selectedAgent,setSelectedAgent]}
            projectId={project?.id}
            loadingAgents={phase === 'loading' || catalog.loadingAgents}
            agentsError={phase === 'unavailable' ? error ?? labels.coreUnavailable : catalog.agentsError}
            loadingModels={catalog.loadingModels} modelsError={catalog.modelsError}
            onRefreshAgents={() => { void catalog.refreshAgents() }}
            onRefreshModels={() => { void catalog.refreshModels() }}
            onCreate={() => {
              const { id, draft } = createDraftAgent({ browser: true })
              return catalog.save(id, 0, draft)
            }}
            onSave={catalog.save}
            onPublish={catalog.publish}
          />
        </Suspense>
      </div>}
      {screen === 'workflows' && <div className="catalog-stage">
        <Suspense fallback={<div className="wf-empty" role="status">{labels.loadingWorkflows}</div>}>
          <ProductionWorkflows workspace={workflowWorkspace} revisions={actualRevisions} inspectorHost={inspectorHost}
            project={project} onStarted={openWorkflowRun} />
        </Suspense>
      </div>}
      {screen === 'runs' && <Suspense fallback={<p role="status">{labels.loadingRuns}</p>}>
        <WorkflowRuns key={runTarget?.runId ?? project?.id} project={project} projects={projects}
          revisions={actualRevisions} initialChatId={runTarget?.chatId} onSelectRun={openWorkflowRun}
          initialRunId={runTarget && runTarget.projectId === project?.id ? runTarget.runId : undefined}
          onWorkflows={() => selectScreen('workflows')} onRequests={() => selectScreen('requests')}
          onOpenChat={(id, chatId, turnId) => { void openWorkflowChat(id, chatId, turnId) }} />
        {error && <p role="alert" className="app-error">{error}</p>}
      </Suspense>}
      {screen === 'requests' && <Suspense fallback={<p role="status">{labels.loadingRequests}</p>}>
        <WorkflowApprovals projects={projects} onOpenRun={openWorkflowRun} onOpenProject={selectConversation}
          onOpenChat={(id, chatId, turnId) => { void openWorkflowChat(id, chatId, turnId) }} />
      </Suspense>}
      {(screen==='usage'||screen==='logs')&&<Suspense fallback={<p role="status">{locale==='ru'?'Загрузка…':'Loading…'}</p>}>
        <Insights key={screen} screen={screen} projects={projects} connected={connected}/>
      </Suspense>}
      {screen==='examples'&&<WorkflowExamples connected={connected} onInstalled={({project})=>{
        update({type:'project',project})
        void catalog.refreshAgents()
      }} onOpen={({project,workflowId})=>{
        update({type:'project',project})
        projectList.select(project.id)
        workflowWorkspace[1](state=>({...state,selectedId:workflowId}))
        selectScreen('workflows')
      }}/>}
      {screen==='settings'&&(storage?<ChatMemory key={storage.id??'all'} initialId={storage.id}
        onClose={storage.id?exitSettings:()=>selectScreen('settings')}
        onChanged={()=>{setHistoryTarget(undefined);setReload(n=>n+1);sessions.refresh()}}/>:
        <WorkspaceSettings connected={connected} components={components.panel} onMemory={()=>showStorage()}/>)}
      {screen === 'chats' && (
        <OpenCapture.Provider value={capture=>{
          if(capture.projectId===project?.id && capture.conversationId===conversationId)
            setFileOpenRequest({projectId:project.id,sequence:++browserRequestSequence.current,capture})
        }}>
        <Chat
          key={historyTarget ? `history-${historyTarget.key}` : 'chat'}
          project={project}
          conversation={conversation}
          onReturnToRun={conversation?.managedWorkflowRunId ? () => {
            const runId = conversation.managedWorkflowRunId!
            const parent = sessions.state.runs.find(run => run.id === runId)
            if (parent) { openWorkflowRun(parent.projectId, runId, conversation.id); return }
            // A parallel lane's chat can live in a different project than its parent.
            const epoch = ++navigationEpoch.current
            void window.piPa.request({ type: 'workflow.run.get', runId }).then(result => {
              if (epoch === navigationEpoch.current && 'activations' in result && result.id === runId)
                openWorkflowRun(result.projectId, runId, conversation.id)
            }).catch(failure => { if (epoch === navigationEpoch.current) setError(ipcError(failure)) })
          } : undefined}
          onMemory={conversationId?()=>showStorage(conversationId):undefined}
          onStartChat={(mode,agent)=>newChat(agent,mode)}
          viewportRef={visits.viewport} readingPosition={readingPosition}
          highlightTurnId={historyTarget?.turnId}
          agentLabel={pinnedRevision ? `${pinnedRevision.name} · v${pinnedRevision.number}` : conversation?.agentRevisionId ? chatMessages[locale].pinnedRevision : undefined}
          onOpenWorkflowBrowser={connected && workflowBrowser && conversationId
            ? () => setBrowserRequest({ conversationId, sequence: ++browserRequestSequence.current }) : undefined}
          turns={chatTurns}
          modeChanges={chatModeChanges}
          error={error}
          loading={phase === 'loading'}
          connected={connected}
          draft={draft}
          unreadTurnId={unreadTurn} onViewLatest={markLatest} onLeaveSearch={() => setHistoryTarget(undefined)}
          onOpenChild={entry=>{
            if(!project||entry.projectId!==project.id||!connected)return
            const projectId=project.id, epoch=navigationEpoch.current
            void window.piPa.request({type:'snapshot',conversationId:entry.conversationId}).then(value=>{
              if(navigationEpoch.current!==epoch)return
              const fresh=value as Snapshot
              const child=fresh.conversations.find(chat=>chat.id===entry.conversationId&&chat.projectId===projectId&&chat.managedSubagentId)
              if(!child||!fresh.turns.some(turn=>turn.id===entry.turnId&&turn.conversationId===child.id))return
              void openWorkflowChat(projectId,child.id,entry.turnId)
            }).catch(failure=>setError(ipcError(failure)))
          }}
          moreHistory={pages.more}
          historyLoading={pages.loading}
          historyError={pages.error}
          onLoadHistory={pages.older}
          onRewind={event=>{pages.remove(event.removedTurnIds,event.beforeHistorySeq);update({type:'event',event});setHistoryTarget(undefined)}}
          onOpenLink={href=>{ void window.piPa.openMessageLink(href,locale).catch(failure=>setError(ipcError(failure))) }}
          onSource={!managedChat&&conversationId&&project?source=>{
            if(source.projectId===project.id)setBrowserRequest({conversationId,sequence:++browserRequestSequence.current,source})
          }:undefined}
          agents={catalog.agents}
          agentsLoading={catalog.loadingAgents}
          agentsError={catalog.agentsError}
          onOpenAgents={()=>selectScreen('agents')}
          onChangeAgent={async(id,expectedVersion,agentRevisionId)=>{
            if(forkLocks(id))throw Error(labels.forkPending)
            const saved=await window.piPa.request({type:'conversation.agent',conversationId:id,expectedVersion,agentRevisionId}) as Conversation
            update({type:'conversation',conversation:saved})
          }}
          onOpenProject={connected&&!navigationBusy?()=>void openProject():undefined}
          onOpenAttachment={connected && project ? file=>{
            if(file.projectId===project.id)setFileOpenRequest({projectId:project.id,sequence:++browserRequestSequence.current,segments:[...file.segments]})
          }:undefined}
          settings={{
            models: catalog.models,
            loading: catalog.loadingModels,
            error: catalog.modelsError,
            inherited: pinnedRevision?.settings,
            onLoad: () => { if (connected) catalog.ensureModels() },
            onRefresh: () => { void catalog.refreshModels() },
            onSave: saveChatConfig,
            saving: conversationId ? savingConfigs[conversationId] : undefined,
          }}
          annotations={chatAnnotations}
          files={chatFiles}
          image={chatImage}
          onImage={canAttachFile && draftKey ? image=>setImages(previous=>({...previous,[draftKey]:image})) : undefined}
          onAttachFile={canAttachFile ? attachFile : undefined}
          onRemoveFile={index => {
            if (draftKey) setAttachments(previous => ({ ...previous, [draftKey]: (previous[draftKey] ?? []).filter((_file, at) => at !== index) }))
          }}
          onEditAnnotation={(index,note)=>{
            if(conversationId&&!sending.current)setAnnotations(existing=>({...existing,[conversationId]:(existing[conversationId]??[]).map((a,i)=>i===index?{...a,note}:a)}))
          }}
          onShareAnnotation={(index,share)=>{
            if(conversationId&&!sending.current)setAnnotations(existing=>({...existing,[conversationId]:(existing[conversationId]??[]).map((a,i)=>{
              if(i!==index||!a.mark)return a
              const {sendImage,...rest}=a
              return share?{...rest,sendImage:true as const}:rest
            })}))
          }}
          onRemoveAnnotation={index => {
            forgetMark(chatAnnotations[index]?.mark)
            if (conversationId) setAnnotations(existing => ({ ...existing, [conversationId]: (existing[conversationId] ?? []).filter((_item, at) => at !== index) }))
          }}
          submitting={submitting}
          aborting={aborting}
          onDraftChange={(value) => {
            if (draftKey) setDrafts((existing) => ({ ...existing, [draftKey]: value }))
          }}
          onSend={() => { void sendMessage() }}
          onAbort={(turnId, onlyQueued) => { void abortTurn(turnId, onlyQueued) }}
          onRecover={async request => {
            try {
              const saved = await window.piPa.request(request) as Conversation
              update({type:'conversation', conversation:saved})
              return saved
            } catch (failure) {
              throw new Error(ipcError(failure), {cause:failure})
            }
          }}
          onChangeMode={changeChatMode}
          onCompact={compactConversation}
          fork={conversationId ? forks[conversationId] : undefined}
          onFork={conversation ? () => { void forkConversation(conversation) } : undefined}
          onReload={phase === 'unavailable' && !lostConnection ? retry : undefined}
        />
        </OpenCapture.Provider>
      )}
      <NoticeCenter open={n=>{
        setAgentPicker(undefined)
        if(n.scope==='run')openWorkflowRun(n.projectId,n.targetId)
        else void openWorkflowChat(n.projectId,n.targetId,n.kind==='completed'?n.eventId:undefined)
      }}/>
    </WorkspaceLayout>
    {proposals.dialog}
    </ProposalProvider>
  )
}
