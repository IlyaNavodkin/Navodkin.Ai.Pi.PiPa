import { useProjectDrop } from './project-media'
import { WorkflowSteer } from './workflows/workflow-steer'
import { Mascot, ReplyAuthor } from './ui/mascot'
import {RemovedImage,MemoryWarning} from './memory-warning'
import {mountExecutionOverview,turnEvidence} from './ui/execution-overview'
import {captureText} from '../../../packages/contracts/capture-status'
import './ui/observation.css'
import {configPhase,groupNeighbors,timeline} from './ui/chat-state'
import {BrowserMarkCard} from './browser-selection'
import {useFileMention} from './file-mention'
import {DraftImage,SavedImage,useImagePaste} from './chat-image'
import type {ChatImage} from '../../../packages/contracts/chat-image'
import {MAX_ANNOTATION_NOTE} from '../../../packages/contracts/browser'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type RefObject } from 'react'
import { Button, Checkbox, NativeSelect,Popover,Textarea } from '@mantine/core'
import { configurationNeedsChoice, type AgentDefinition,type AgentSettings,type Conversation, type ConversationMode, type ConversationModeChange, type Project, type Turn } from '../../../packages/contracts'
import {AgentSwitcher} from './agent-switcher'
import type { BrowserAnnotation } from '../../../packages/contracts/browser'
import type { ProjectFileAttachment } from '../../../packages/contracts/files'
import { chatMessages } from './chat-messages'
import {useVirtualFeed} from './ui/use-virtual-feed'
import { presentChatFeed } from './chat-feed'
import type {FeedEntry,ThinkingDisplay} from '../../../packages/contracts/chat-feed'
import { ChatSettings, type ChatSettingsSource } from './chat-settings'
import { useInterfaceLocale } from './locale-provider'
import { useHumanQuestions } from './use-human-questions'
import { ChatRewindDialog, rewindNotice } from './chat-rewind-dialog'
import type { ChatRewindEvent } from '../../../packages/contracts/chat-rewind'
import { messageWebLink } from '../../../packages/contracts/message-links'
import {Icon} from './ui/lucide'
import {CopyText} from './ui/copy-text'
import {BrowserCaptureCard} from './ui/browser-capture-card'
import {inputLines,outputLines} from './ui/audit-lines'
import { MarkdownMessage } from './ui/markdown-message'
import { StatusBadge, type StatusTone } from './ui/status-badge'
import { classifyTool, nearEnd } from './ui/workbench-state'

const transcriptCopy = {
  ru: { new:'Новое', latest:'К последнему', draft:'В черновик', replace:'Заменить текст текущего черновика?', confirm:'Заменить',
    cancel:'Отмена', draftOnly:'Только текст: история, файлы и выполненные действия не меняются.', limited:'Показано начало очень длинного сообщения.',
    openSource:'Открыть источник', read:'Чтение', change:'Изменение', command:'Команда', browser:'Браузер', question:'Вопрос', delegation:'Делегирование',
    external:'Внешний инструмент', other:'Инструмент' },
  en: { new:'New', latest:'Jump to latest', draft:'Use in draft', replace:'Replace the current draft text?', confirm:'Replace',
    cancel:'Cancel', draftOnly:'Text only. History, files and completed actions do not change.', limited:'Only the start of this long message is shown.',
    openSource:'Open source', read:'Inspection', change:'Change', command:'Command', browser:'Browser', question:'Question', delegation:'Delegation',
    external:'External tool', other:'Tool' },
} as const

export interface SupplementalSend {
  inputMode: NonNullable<Turn['inputMode']>
  targetTurnId: string
}

export type ChatForkState =
  | { status: 'pending'; action: 'create' | 'open' }
  | { status: 'opened' }
  | { status: 'failed' | 'unknown'; error: string }
  | { status: 'retry'; requestId: string; error: string }
  | { status: 'ready'; conversation: Conversation; error?: string }

interface ChatProps {
  viewportRef: RefObject<HTMLDivElement|null>
  readingPosition?: {chatId:string;top:number}
  project: Project | undefined
  conversation: Conversation | undefined
  onStartChat?(mode: ConversationMode, agentRevisionId?: string): Promise<string|undefined>
  agentLabel?: string
  highlightTurnId?: string
  unreadTurnId?: string
  moreHistory?:boolean
  historyLoading?:boolean
  historyError?:true
  onLoadHistory?():void
  onMemory?():void
  onViewLatest?(): void
  onLeaveSearch?(): void
  onRewind?(event: ChatRewindEvent): void
  onOpenChild?(entry:Extract<FeedEntry,{kind:'child'}>):void
  onOpenLink?(href: string): void
  onSource?(source:BrowserAnnotation):void
  onShareAnnotation?(index:number,share:boolean):void
  turns: Turn[]
  modeChanges?: ConversationModeChange[]
  error: string | null
  loading: boolean
  connected: boolean
  draft: string
  annotations?: BrowserAnnotation[]
  files?: ProjectFileAttachment[]
  image?:ChatImage
  onImage?(image?:ChatImage):void
  onAttachFile?(file:ProjectFileAttachment):void
  agents?:readonly AgentDefinition[]
  agentsLoading?:boolean
  agentsError?:string
  onOpenAgents?():void
  onChangeAgent?(conversationId:string,version:number,revisionId:string|null):Promise<void>
  onOpenProject?():void
  onOpenAttachment?(file:ProjectFileAttachment):void
  onChangeMode?(conversationId: string, version: number, mode: ConversationMode): Promise<void>
  settings?: ChatSettingsSource
  onEditAnnotation?(index:number,note:string):void
  onRemoveAnnotation?(index: number): void
  onRemoveFile?(index: number): void
  submitting: boolean
  aborting: boolean
  onDraftChange(value: string): void
  onSend(supplement?: SupplementalSend): void
  onAbort(turnId: string, onlyQueued?: true): void
  onCompact?(conversationId: string): Promise<void>
  fork?: ChatForkState
  onFork?: () => void
  onReload?: () => void
  onOpenQuestions?: () => void
  onOpenWorkflowBrowser?: () => void
  onReturnToRun?: () => void
}

export function Chat(props: ChatProps) {
  const { locale } = useInterfaceLocale()
  const labels = chatMessages[locale]
  const composer = labels.composer
  const hints = props.conversation?.agentRevisionId ? labels.mode.agentHints : labels.mode.chatHints
  const askHint = `${hints.ask} ${labels.mode.askLimits}`
  const words = transcriptCopy[locale]
  const [unreadAnchor, setUnreadAnchor] = useState<{ chatId: string; turnId: string }>()
  const [away, setAway] = useState(false)
  const [rewind, setRewind] = useState<{ chatId:string;turn:Turn }>()
  const [rewindBusy,setRewindBusy]=useState(false)
  const [rewound,setRewound]=useState<{chatId:string;message:string;recoveryPath?:string}>()
  const [draftRestore, setDraftRestore] = useState<{ chatId: string; text: string }>()
  const anchorEntered = useRef<string>(undefined)
  const unreadMarker = useRef<HTMLDivElement>(null)
  const composerInput = useRef<HTMLTextAreaElement>(null)
  const mention = useFileMention({input:composerInput,projectId:props.project?.id,scope:props.conversation?.id??props.project?.id,
    text:props.draft,files:props.files,onChange:props.onDraftChange,onAttach:props.onAttachFile})
  const viewport = props.viewportRef
  const restoredPosition=useRef<ChatProps['readingPosition']>(undefined)
  const placedSearch=useRef<string|undefined>(undefined)
  const placedUnread=useRef<string|undefined>(undefined)
  const searchTarget = useRef<HTMLLIElement>(null)
  const followLatest = useRef(true)
  const [sendSelection, setSendSelection] = useState<SupplementalSend & { conversationId: string }>()
  const [settingsFor, setSettingsFor] = useState<string>()
  const [bindingPending,setBindingPending]=useState<string>()
  const bindingLock=useRef(false)
  const [bindingProblem,setBindingProblem]=useState<{id:string;message:string}>()
  const [compactOpen, setCompactOpen] = useState(false)
  const [compactSending, setCompactSending] = useState(false)
  const [compactError, setCompactError] = useState<{ conversationId: string; message?: string }>()
  const modeRequest = useRef<string | null>(null)
  const [modePending, setModePending] = useState<string | null>(null)
  const [modeError, setModeError] = useState<{ id: string; message: string }>()
  const compactRequest = useRef(false)
  const conversationId = props.conversation?.id
  const paste = useImagePaste(conversationId??props.project?.id,props.image,props.onImage)
  const drop=useProjectDrop({conversationId,projectId:props.project?.id,draft:props.draft,files:props.files,
    onDraftChange:props.onDraftChange,onAttachFile:props.onAttachFile,addImage:props.onImage?paste.addFiles:undefined})
  const revisionSettings = useMemo(() => new Map(props.agents?.flatMap(agent =>
    agent.revisions.map(revision => [revision.id, revision.settings] as const))), [props.agents])
  const recipient = props.conversation?.agentRevisionId ? revisionSettings.get(props.conversation.agentRevisionId) : undefined
  const latestReply = props.turns.findLast(turn=>!turn.inputMode&&!turn.operation)
  const history = useMemo(() => presentChatFeed(props.turns, props.modeChanges), [props.turns, props.modeChanges])
  const rowKeys=useMemo(()=>history.map(entry=>'change'in entry?'mode-'+entry.change.seq:entry.key),[history])
  const virtual=useVirtualFeed(conversationId,rowKeys,viewport,followLatest)
  const subagentChat = Boolean(props.conversation?.managedSubagentId)
  const managed = subagentChat || Boolean(props.conversation?.managedWorkflowRunId)
  const highlighted = props.highlightTurnId !== undefined && props.turns.some(turn => turn.id === props.highlightTurnId)
  const currentTurn = props.turns.find((turn) => !turn.inputMode && (turn.status === 'running' || turn.status === 'cancelling'))
    ?? props.turns.find((turn) => !turn.inputMode && turn.status === 'queued')
  const runtimeBlocked = props.conversation?.runtimeBlocked === true
  const configPaused = configurationNeedsChoice(props.conversation?.configState)
  const rewindRecovery=props.conversation?.rewindRecovery
  const interrupted = Boolean(rewindRecovery) || runtimeBlocked || props.turns.some((turn) => turn.status === 'interrupted')
  const running = currentTurn?.status === 'running' && !currentTurn.operation && props.connected && !interrupted && !managed
  const questions = useHumanQuestions(Boolean(props.onOpenQuestions && running && conversationId), conversationId)
  const waitingForAnswer = questions.questions?.some(question => question.turnId === currentTurn?.id && question.status === 'pending')
  const pendingSupplement = props.turns.some((turn) => turn.inputMode && (
    turn.status === 'queued' || turn.status === 'running' || turn.status === 'cancelling'
  ))
  const targetTurnId = running && !props.aborting && !pendingSupplement ? currentTurn.id : undefined
  const sharedMarks=props.annotations?.filter(a=>a.sendImage).length??0
  const hasImages=!!props.image||sharedMarks>0
  const selectedMode = !hasImages && sendSelection?.conversationId === conversationId && sendSelection?.targetTurnId === targetTurnId
    ? sendSelection?.inputMode
    : undefined
  const forkLocksSource = props.fork?.status === 'pending' || props.fork?.status === 'retry'
  const changingMode = Boolean(conversationId && modePending === conversationId)
  const modeDisabled = bindingPending!==undefined || !props.connected || managed || interrupted || configPaused || !!currentTurn || pendingSupplement || compactSending ||
    props.submitting || props.aborting || forkLocksSource || changingMode || rewindBusy
  const changingBinding=bindingPending===conversationId&&bindingPending!==undefined
  const latestUsage=props.turns.findLast(turn=>turn.activity?.usage)?.activity?.usage
  const phase=configPhase(props.conversation)
  const modelStateLabel=phase==='confirmed'?(locale==='ru'?'Подтверждено Pi':'Confirmed by Pi'):
    phase==='pending'?labels.settings.pending:phase==='blocked'?labels.settings.queuePaused:
    latestUsage?.lastInput?(locale==='ru'?'Последний ответ, не подтверждение настроек':'Last reply, not a model acknowledgement'):
    (locale==='ru'?'Настройки по умолчанию':'Default settings')
  const queuedCount=props.turns.filter(turn=>turn.status==='queued'&&!turn.inputMode).length
  const runningTools=currentTurn?.activity?.tools.filter(tool=>tool.status==='running')??[]
  const act=runningTools.at(-1)
  const runningCaption=act?.name==='browser_headless'?(locale==='ru'?'Pi проверяет страницу в фоне…':'Pi is inspecting a background page…'):
    act?(locale==='ru'?'Выполняется: ':'Running: ')+act.name+(runningTools.length>1?' +'+(runningTools.length-1):''):
    currentTurn?.feed?.at(-1)?.kind==='text'?(locale==='ru'?'Пишет ответ…':'Writing…'):(locale==='ru'?'Подготавливает ответ…':'Preparing a reply…')
  const pickedModel=props.conversation?.appliedConfig?.model??props.conversation?.config?.model??latestUsage?.lastInput?.modelId??props.settings?.inherited?.model
  const model=props.settings?.models.find(value=>value.id===pickedModel)
  const textOnly=hasImages&&phase==='confirmed'&&model?.vision===false
  const canSend = !textOnly && !paste.busy && !drop.reading && !mention.reading && !changingBinding&&!rewindBusy && !changingMode && !configPaused && props.connected && !interrupted && !props.submitting && !managed && !forkLocksSource && props.draft.trim().length > 0
  const level=props.conversation?.appliedConfig?.thinking??props.conversation?.config?.thinking??props.settings?.inherited?.thinking??'default'
  const observedInput=latestUsage?.lastInput?.modelId===model?.id?latestUsage?.lastInput?.tokens:undefined
  const occupancy=observedInput!==undefined&&model?.contextWindow?Math.min(100,100*observedInput/model.contextWindow):undefined
  const settingsOpen = !managed && !runtimeBlocked && conversationId !== undefined && conversationId === settingsFor
  async function toggleSettings() {
    if(settingsOpen){setSettingsFor(undefined);return}
    props.settings?.onLoad()
    const id=conversationId??await props.onStartChat?.('work')
    if(id)setSettingsFor(id)
  }
  const hasCompletedChat = props.turns.some(turn => !turn.inputMode && !turn.operation && turn.status === 'succeeded')
  const idleCompleted = props.connected && !interrupted && !managed && !props.submitting && !props.aborting &&
    currentTurn === undefined && !pendingSupplement && hasCompletedChat && !rewindBusy
  const canCompact = idleCompleted && !forkLocksSource && !configPaused
  const canFork = props.connected && (props.fork?.status === 'ready' ||
    (idleCompleted && !configPaused && !compactSending && props.fork?.status !== 'pending' && props.fork?.status !== 'unknown'))
  const connectedEditable=idleCompleted&&!configPaused&&!forkLocksSource&&!compactSending&&!changingMode
  const forkLabel = props.fork?.status === 'retry' ? labels.fork.verify
    : props.fork?.status === 'ready' ? labels.fork.open : labels.fork.create

  async function bind(revisionId:string|null){
    const chat=props.conversation
    if (!chat && revisionId && !modeDisabled) return props.onStartChat?.('work', revisionId)
    if(!chat||!props.onChangeAgent||modeDisabled||bindingLock.current)return
    bindingLock.current=true;setBindingPending(chat.id);setBindingProblem(undefined)
    try{await props.onChangeAgent(chat.id,chat.agentBindingVersion??0,revisionId)}
    catch(failure){setBindingProblem({id:chat.id,message:failure instanceof Error?failure.message:String(failure)})}
    finally{bindingLock.current=false;setBindingPending(undefined)}
  }

  useLayoutEffect(() => {
    setSendSelection(undefined)
  }, [conversationId, targetTurnId])

  useLayoutEffect(() => {
    setRewind(undefined)
    setRewindBusy(false)
    setRewound(undefined)
    anchorEntered.current = undefined
    placedSearch.current=undefined
    placedUnread.current=undefined
    followLatest.current = true
    setUnreadAnchor(undefined)
    setAway(false)
    setDraftRestore(undefined)
    setSettingsFor(current=>current===conversationId?current:undefined)
    setCompactOpen(false)
    setCompactError(undefined)
  }, [conversationId])

  useLayoutEffect(() => {
    const position=props.readingPosition
    if(position && position!==restoredPosition.current && position.chatId===conversationId &&
       !props.loading && !props.historyLoading && !highlighted && history.length && viewport.current){
      restoredPosition.current=position
      anchorEntered.current=conversationId
      followLatest.current=false
      viewport.current.scrollTop=position.top
      setAway(true)
      virtual.onScroll()
    }
  },[conversationId,props.readingPosition,props.loading,props.historyLoading,highlighted,history.length])

  useLayoutEffect(() => {
    if (!conversationId || props.loading || highlighted || anchorEntered.current === conversationId || !props.turns.length) return
    anchorEntered.current = conversationId
    if (props.unreadTurnId) {
      followLatest.current = false
      setUnreadAnchor({ chatId:conversationId, turnId:props.unreadTurnId })
      setAway(true)
    }
  }, [conversationId,props.loading,props.turns.length,props.unreadTurnId,highlighted])

  useLayoutEffect(() => {
    if(highlighted||!unreadAnchor||unreadAnchor.chatId!==conversationId||placedUnread.current===unreadAnchor.turnId)return
    if(!unreadMarker.current){
      const entry=history.find(item=>'turn'in item&&item.showPrompt&&item.turn.id===unreadAnchor.turnId)
      if(entry&&'turn'in entry)virtual.seek(entry.key)
      return
    }
    placedUnread.current=unreadAnchor.turnId
    unreadMarker.current?.scrollIntoView({ block:'start', inline:'nearest' })
    const element = viewport.current
    if (element && nearEnd(element.scrollHeight,element.scrollTop,element.clientHeight)) {
      followLatest.current = true
      setAway(false)
      props.onViewLatest?.()
    }
    // Move only to the initial unread marker. New stream chunks must not fight someone reading history.
  }, [unreadAnchor,conversationId,highlighted,virtual.range.start,virtual.range.end])


  useLayoutEffect(() => {
    if (!canCompact) setCompactOpen(false)
  }, [canCompact])

  useLayoutEffect(() => {
    const element = viewport.current
    if (element && !highlighted && followLatest.current) {
      element.scrollTop = element.scrollHeight
      props.onViewLatest?.()
    }
  }, [conversationId, history, highlighted, props.onViewLatest])

  useEffect(() => {
    const focus = () => { if (followLatest.current && !highlighted) props.onViewLatest?.() }
    window.addEventListener('focus',focus)
    return () => window.removeEventListener('focus',focus)
  },[highlighted,props.onViewLatest])


  useLayoutEffect(() => {
    const target = searchTarget.current
    if(!highlighted||placedSearch.current===props.highlightTurnId)return
    if(!target){
      const entry=history.find(item=>'turn'in item&&item.showPrompt&&item.turn.id===props.highlightTurnId)
      if(entry&&'turn'in entry)virtual.seek(entry.key)
      return
    }
    followLatest.current = false
    setAway(true)
    placedSearch.current=props.highlightTurnId
    target.scrollIntoView({ block: 'center', inline: 'nearest' })
    target.focus({ preventScroll: true })
  }, [conversationId, highlighted, props.highlightTurnId,virtual.range.start,virtual.range.end])

  function jumpToLatest() {
    const element = viewport.current
    if (!element) return
    followLatest.current = true
    placedSearch.current=undefined
    element.scrollTop = element.scrollHeight
    setAway(false)
    virtual.onScroll()
    element.focus({preventScroll:true})
    props.onLeaveSearch?.()
    props.onViewLatest?.()
  }

  function restoreText(text: string, confirmed = false) {
    if (!conversationId || !props.connected || managed || interrupted || props.submitting) return
    if (!confirmed && props.draft.trim() && props.draft !== text) {
      setDraftRestore({ chatId:conversationId, text })
      return
    }
    props.onDraftChange(text)
    setDraftRestore(undefined)
    composerInput.current?.focus()
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!canSend) return
    for (const popup of event.currentTarget.querySelectorAll('details.pipa-toolbar-item[open]')) popup.removeAttribute('open')
    props.onSend(selectedMode && targetTurnId ? { inputMode: selectedMode, targetTurnId } : undefined)
  }

  async function changeMode(mode: ConversationMode): Promise<void> {
    const chat = props.conversation
    if (!chat && !modeDisabled) { await props.onStartChat?.(mode); return }
    if (!chat || !props.onChangeMode || modeDisabled || modeRequest.current === chat.id || mode === (chat.mode ?? 'work')) return
    modeRequest.current = chat.id
    setModePending(chat.id)
    setModeError(undefined)
    try { await props.onChangeMode(chat.id, chat.modeVersion ?? 0, mode) }
    catch (error) { setModeError({ id: chat.id, message: error instanceof Error ? error.message : labels.mode.failed }) }
    finally {
      if (modeRequest.current === chat.id) { modeRequest.current = null; setModePending(null) }
    }
  }

  async function compact(): Promise<void> {
    if (!canCompact || !conversationId || !props.onCompact || compactRequest.current) return
    compactRequest.current = true
    setCompactSending(true)
    setCompactError(undefined)
    try {
      await props.onCompact(conversationId)
      setCompactOpen(false)
    } catch (failure) {
      setCompactError({ conversationId, message: failure instanceof Error ? failure.message : undefined })
    } finally {
      compactRequest.current = false
      setCompactSending(false)
    }
  }

  return (
    <main className="main" {...drop.handlers}>
      <header className="chat-heading">
        <div>
          {props.project && <p className="project-path" title={props.project.root}>
            <Icon name="folder" size={13}/><bdi>{props.project.title}</bdi>
            <Icon name="chevron-right" size={12}/><span>{props.conversation?.managedWorkflowRunId?'Workflow':locale==='ru'?'Чаты':'Chats'}</span>
          </p>}
          <h1 title={props.conversation?.title}>{props.conversation?.title ?? props.project?.title ?? labels.title}</h1>
        </div>
        {props.conversation && <div className="chat-heading-status">
          {props.agentLabel && <span className="chat-badge" aria-label={labels.agentRevision}>{props.agentLabel}</span>}
          {subagentChat && <span className="chat-badge">{labels.subagentChat}</span>}
          {props.onReturnToRun && <Button className="button button-small" variant="default" onClick={props.onReturnToRun}>
            {locale === 'ru' ? 'К запуску' : 'Back to run'}
          </Button>}
          {props.onOpenQuestions && !subagentChat && <Button className="button button-small" variant={waitingForAnswer ? 'filled' : 'default'}
            onClick={props.onOpenQuestions}>{waitingForAnswer ? labels.question : labels.questions}</Button>}
          {props.onFork && !managed && <Button
            type="button" className="button button-small button-quiet" variant="default"
            disabled={!canFork}
            title={!hasCompletedChat ? labels.requiresCompletedTurn : labels.fork.hint}
            onClick={() => {
              setSettingsFor(undefined)
              setCompactOpen(false)
              props.onFork?.()
            }}
          >{forkLabel}</Button>}
          <span className={currentTurn ? 'status status-active' : 'status'} role="status">
            {!props.connected ? labels.coreUnavailable
              : interrupted ? labels.status.interrupted
              : configPaused ? labels.settings.queuePaused : waitingForAnswer?(locale==='ru'?'Ждёт ответа':'Waiting for you'):currentTurn ? labels.status[currentTurn.status] : labels.ready}
          </span>
        </div>}
      </header>
      <div>
        {changingMode&&<p className="chat-policy-caption" role="status">{labels.mode.saving}</p>}
        {conversationId&&props.connected&&props.onMemory&&<MemoryWarning key={conversationId} id={conversationId} open={props.onMemory}
          occupancy={occupancy} turn={currentTurn?.id} captures={currentTurn?.feed?.filter(item=>item.kind==='capture').length}/>}
        {bindingProblem&&bindingProblem.id===conversationId&&<p role="alert" className="app-error">{bindingProblem.message}</p>}
        {modeError && modeError.id === conversationId && <p className="app-error" role="alert">{modeError.message}</p>}
        {rewindRecovery&&<p className="app-error" role="alert">{rewindRecovery.message}
          {rewindRecovery.path&&<> <bdi>{rewindRecovery.path}</bdi></>}</p>}
        {props.error && <p className="app-error" role="alert">{props.error}</p>}
        {rewound?.chatId===conversationId && rewound && <p className="chat-settings-status" role="status">{rewindNotice(locale)}
          {rewound.recoveryPath&&<> {locale==='ru'?'Оригинал сохранён:':'Original saved:'} <bdi>{rewound.recoveryPath}</bdi></>}
          {' '}<button type="button" className="pipa-text-button" disabled={!props.connected||props.submitting||interrupted}
            title={words.draftOnly} onClick={()=>restoreText(rewound.message)}>
            {locale==='ru'?'Редактировать текст реплики':'Edit message text'}</button></p>}
        {compactError?.conversationId === conversationId && compactError &&
          <p className="app-error" role="alert">{compactError.message ?? labels.compact.error}</p>}
        {props.fork?.status === 'pending' && <p className="chat-settings-status" role="status">{
          props.fork.action === 'create' ? labels.fork.pending : labels.fork.loading
        }</p>}
        {props.fork?.status === 'opened' && <p className="chat-settings-status" role="status">{labels.fork.created}</p>}
        {props.fork?.status === 'ready' && !props.fork.error && <p className="chat-settings-status" role="status">{labels.fork.ready}</p>}
        {props.fork && 'error' in props.fork && props.fork.error && <p className="app-error" role="alert">{props.fork.error}</p>}
        {props.conversation?.configState && !runtimeBlocked && !settingsOpen && <p className={`chat-settings-status${configPaused ? ' error-text' : ''}`}
          role={configPaused ? 'alert' : 'status'}>{labels.settings.configurationState[props.conversation.configState]}</p>}
      </div>
      <div className="pipa-transcript-frame"><div
        className="viewport"
        ref={viewport}
        tabIndex={-1}
        onScroll={(event) => {
          virtual.onScroll()
          const element = event.currentTarget
          const atEnd = nearEnd(element.scrollHeight,element.scrollTop,element.clientHeight)
          followLatest.current = atEnd
          setAway(!atEnd)
          if (atEnd) props.onViewLatest?.()
        }}
      >
        {props.moreHistory&&<div className="pipa-older-row"><button type="button" className="pipa-quiet-action"
          disabled={props.historyLoading} onClick={()=>{followLatest.current=false;props.onLoadHistory?.()}}>
          {locale==='ru'?'Загрузить предыдущие ходы':'Load earlier turns'}
        </button></div>}
        {props.historyError&&<p role="alert" className="pipa-older-row">{locale==='ru'?'Не удалось прочитать историю.':'Could not read chat history.'}</p>}
        {history.length > 0 ? (
          <ol className="transcript pipa-virtual-feed" ref={virtual.list} aria-label={labels.history}>
            {virtual.range.before>0&&<li role="presentation" aria-hidden="true" className="pipa-feed-spacer" style={{height:virtual.range.before}}/>}
            {history.slice(virtual.range.start,virtual.range.end).map((entry) => 'change' in entry ? (
              <li key={`mode-${entry.change.seq}`} data-virtual-key={`mode-${entry.change.seq}`} className="chat-mode-marker" data-mode-change={entry.change.mode}
                data-history-seq={entry.change.seq} data-inherited={entry.change.inherited}>
                <span>{labels.mode.changed(labels.mode[entry.change.previousMode], labels.mode[entry.change.mode])}
                  {entry.change.inherited && ` · ${labels.mode.inherited}`}</span>
              </li>
            ) : (
              <ChatTurn
                key={entry.key}
                virtualKey={entry.key}
                activeAvatar={entry.turn===latestReply||entry.turn.status==='running'}
                settings={entry.turn.agentRevision ? revisionSettings.get(entry.turn.agentRevision.id) : undefined}
                turn={entry.turn} feed={entry.feed} showPrompt={entry.showPrompt} onOpenChild={props.onOpenChild}
                unreadMarker={entry.showPrompt && unreadAnchor?.chatId === conversationId && unreadAnchor?.turnId === entry.turn.id ? unreadMarker : undefined}
                searchTarget={entry.showPrompt && entry.turn.id === props.highlightTurnId ? searchTarget : undefined}
                canDequeue={props.connected && !props.aborting}
                onDequeue={subagentChat ? undefined : () => props.onAbort(entry.turn.id, true)}
                onOpenAttachment={props.onOpenAttachment}
                onOpenLink={props.onOpenLink}
                onSource={props.onSource}
                onRewind={props.onRewind && connectedEditable && conversationId ? turn=>{
                  setRewound(undefined);setRewind({chatId:conversationId,turn})
                }:undefined}
                onRestoreText={managed || interrupted || !props.connected || props.submitting ? undefined : restoreText}
              />
            ))}
            {virtual.range.after>0&&<li role="presentation" aria-hidden="true" className="pipa-feed-spacer" style={{height:virtual.range.after}}/>}
          </ol>
        ) : (
          <div className="empty-state">
            <Mascot active name={recipient?.name ?? props.agentLabel} avatar={recipient?.avatar} tone={recipient?.avatarTone} appearance={recipient?.appearance}/>
            {(props.loading||props.historyLoading) ? <h2 role="status">{labels.workspaceLoading}</h2>
              : !props.connected ? <h2>{labels.workspaceUnavailable}</h2>
              : subagentChat ? <h2>{labels.emptySubagentChat}</h2>
              : props.project ? <h2>{labels.emptyChat}</h2>
              : <h2>{labels.openProject}</h2>}
            {props.connected && !props.loading && !subagentChat && (
              <p>{props.project ? labels.projectContext : labels.openProjectHint}</p>
            )}
            {!props.project && props.onOpenProject && !props.loading && <Button className="button" variant="default" onClick={props.onOpenProject}>
              {locale==='ru'?'Выбрать папку':'Choose folder'}
            </Button>}
            {props.onReload && (
              <Button className="button" variant="default" onClick={props.onReload}>{labels.reconnect}</Button>
            )}
          </div>
        )}
      </div>
      {away && history.length > 0 && <div className="pipa-jump-frame"><button className="pipa-jump-latest" type="button" onClick={jumpToLatest}>↓ {words.latest}</button></div>}
      </div>
      {props.conversation?.managedWorkflowRunId && <WorkflowSteer key={props.conversation.id}
        runId={props.conversation.managedWorkflowRunId} conversationId={props.conversation.id}
        targetTurnId={currentTurn?.status === 'running' && !interrupted ? currentTurn.id : undefined}
        recipient={props.agentLabel ?? props.conversation.title} disabled={!props.connected || pendingSupplement || props.aborting} />}
      {managed && (currentTurn?.status !== 'running' || subagentChat || interrupted) &&
        <p className="composer-notice" role="status">{subagentChat ? labels.subagentReadOnly : labels.managedChat}</p>}
      {props.onOpenWorkflowBrowser && currentTurn && !interrupted && <div className="composer-notice">
        <p>{labels.workflowBrowserHint}</p>
        <Button className="button button-small" variant="default" onClick={props.onOpenWorkflowBrowser}>
          {labels.openWorkflowBrowser}
        </Button>
      </div>}
      {(props.conversation || (props.project && props.onStartChat)) && !managed && (
        <form className="composer" aria-label={composer.region} onSubmit={submit}>
          <div className="composer-box pipa-composer-box">
            {(running||props.submitting||queuedCount>0)&&<div className="pp-activity-strip" role="status">
              <span className="pipa-composer-activity">{props.submitting?(locale==='ru'?'Отправка…':'Sending…'):waitingForAnswer?
                (locale==='ru'?'Агент ждёт вашего ответа':'Agent is waiting for you'):running?runningCaption:labels.status.queued}</span>
              {queuedCount>0&&<span>{locale==='ru'?'Очередь':'Queued'} · {queuedCount}</span>}
            </div>}
            {(phase==='blocked'||phase==='pending')&&<p className="pp-ack" data-ack={phase} role={phase==='blocked'?'alert':'status'}>
              <Icon name={phase==='blocked'?'controls':'clock'} size={13}/>
              {props.conversation?.configState?labels.settings.configurationState[props.conversation.configState]:modelStateLabel}
            </p>}
            <Annotations onEdit={!props.submitting?props.onEditAnnotation:undefined} annotations={props.annotations}
              onRemove={!props.submitting?props.onRemoveAnnotation:undefined} onOpenLink={props.onOpenLink}
              onSource={props.onSource} onShare={!props.submitting?props.onShareAnnotation:undefined}/>
            {sharedMarks>0&&<p className={textOnly?'error-text':'chat-policy-caption'} role="status">{textOnly?
              (locale==='ru'?'Модель принимает только текст. Отключите передачу PNG или смените модель.':'Text-only model. Uncheck the PNGs or change models.'):
              (locale==='ru'?'Провайдер получит фрагменты PNG · ':'PNG crops for the provider · ')+sharedMarks}</p>}
            {draftRestore && draftRestore.chatId === conversationId && <div className="pipa-draft-confirm">
              <p>{words.replace} <small>{words.draftOnly}</small></p>
              <button type="button" className="pipa-text-button" onClick={() => restoreText(draftRestore.text,true)}>{words.confirm}</button>
              <button type="button" className="pipa-text-button" onClick={() => setDraftRestore(undefined)}>{words.cancel}</button>
            </div>}
            <FileAttachments files={props.files} onOpen={props.onOpenAttachment} onRemove={props.onRemoveFile} />
            {drop.issue&&<p role="alert" className="error-text">{drop.issue}</p>}
            {drop.reading&&<p role="status">{locale==='ru'?'Чтение файла…':'Reading file…'}</p>}
            {paste.busy&&<p role="status">{locale==='ru'?'Подготовка изображения…':'Preparing image…'}</p>}
            {paste.error&&<p role="alert" className="error-text">{paste.error}</p>}
            {props.image&&<DraftImage image={props.image} remove={props.onImage?()=>props.onImage?.(undefined):undefined} textOnly={textOnly}/>}
            {interrupted && (
              <p className="composer-notice" role="status">
                {runtimeBlocked ? composer.runtimeBlocked : composer.interrupted}
              </p>
            )}
            {mention.popup}
            <Textarea spellCheck={true} {...mention.aria}
              onPaste={paste.paste}
              ref={composerInput}
              aria-label={composer.message}
              placeholder={running?(locale==='ru'?'Следующее сообщение попадёт в очередь':'Your next message will be queued'):composer.message+(locale==='ru'?' · @ для файла':' · @ for files')}
              rows={2}
              maxLength={32768}
              value={props.draft}
              disabled={interrupted || !props.connected}
              onChange={(event) => { props.onDraftChange(event.target.value);mention.track(event.currentTarget) }}
              onClick={event=>mention.track(event.currentTarget)}
              onBlur={mention.close}
              onKeyDown={(event) => {
                if(mention.keyDown(event))return
                if(['ArrowLeft','ArrowRight','Home','End'].includes(event.key))mention.close()
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  event.currentTarget.form?.requestSubmit()
                }
              }}
            />
            <div className="composer-actions pipa-composer-actions" onKeyDown={e=>{
              if(e.key!=='Escape'||e.nativeEvent.isComposing)return
              const details=(e.target as HTMLElement).closest('details')
              if(details){details.open=false;details.querySelector('summary')?.focus()}
            }}>
              <AgentSwitcher key={conversationId??props.project?.id} agents={props.agents??[]} revisionId={props.conversation?.agentRevisionId}
                label={props.agentLabel} pending={changingBinding} disabled={modeDisabled||changingBinding}
                loading={props.agentsLoading} error={props.agentsError} hasQueue={!!currentTurn||pendingSupplement}
                onCatalog={props.onOpenAgents} onChoose={id=>{void bind(id)}}/>
              <details name="pipa-compose-tools" className="pipa-toolbar-item pipa-mode-chooser"><summary><i aria-hidden="true" className="pp-mode-dot" data-mode={props.conversation?.mode??'work'}/>{labels.mode[props.conversation?.mode??'work']}<Icon name="chevron-down" size={13}/></summary>
                <div className="pipa-toolbar-popup pipa-mode-popup">
          {props.onChangeMode && !managed && <div className="chat-mode" role="group" aria-label={labels.mode.label}>
            {(['work', 'ask'] as const).map(mode => <button type="button" className="chat-mode-option" key={mode}
              aria-pressed={(props.conversation?.mode ?? 'work') === mode} disabled={modeDisabled||changingBinding}
              title={modeDisabled ? labels.mode.busy : mode === 'ask' ? askHint : hints.work}
              onClick={event => { event.currentTarget.closest('details')?.removeAttribute('open'); void changeMode(mode) }}><i aria-hidden="true" className="pp-mode-dot" data-mode={mode}/>{labels.mode[mode]}</button>)}
          </div>}

                  <p><strong>Ask</strong> — {askHint}</p>
                  <p><strong>Work</strong> — {hints.work}</p>
                </div>
              </details>
              {props.onAttachFile&&<>
                <input type="file" key={conversationId??props.project?.id} hidden ref={drop.picker}
                  onChange={event=>{const file=event.currentTarget.files?.[0];event.currentTarget.value='';void drop.pick(file)}}/>
                <button type="button" className="pipa-quiet-action" disabled={drop.reading||paste.busy} onClick={()=>drop.picker.current?.click()}
                aria-label={locale==='ru'?'Приложить файл':'Attach a file'} title={locale==='ru'?'Приложить файл':'Attach a file'}><Icon name="paperclip"/></button></>}
              {props.settings&&<Popover width="min(336px, calc(100vw - 32px))" transitionProps={{duration:0}} opened={settingsOpen} onChange={open=>{if(!open)setSettingsFor(undefined)}} position="top-start" withinPortal shadow="md">
                <Popover.Target><button type="button" className="pipa-quiet-action pipa-model-open" aria-label={labels.openModelSettings} title={modelStateLabel} data-ack={phase}
                  disabled={runtimeBlocked} onClick={e=>{
                    for(const popup of e.currentTarget.form?.querySelectorAll('details.pipa-toolbar-item[open]')??[])popup.removeAttribute('open')
                    void toggleSettings()
                  }}>
                  <span className="pipa-model-dot" data-confirmed={phase==='confirmed'}/><span>{model?.name??pickedModel??(locale==='ru'?'Автовыбор':'Automatic')}</span><Icon name="chevron-down" size={13}/>
                </button></Popover.Target>
                <Popover.Dropdown className="pipa-model-popover">
                  {props.settings&&props.conversation&&(

          <ChatSettings
            key={`${props.conversation.id}:${props.conversation.config?.version ?? 0}`}
            conversation={props.conversation}
            source={props.settings}
            connected={props.connected}
            busy={props.submitting || props.aborting || compactSending || forkLocksSource || (currentTurn !== undefined && (!configPaused || currentTurn.status !== 'queued')) || pendingSupplement || changingBinding || changingMode}
          />

                  )}
                </Popover.Dropdown>
              </Popover>}
              <button type="button" className="pipa-quiet-action" disabled={runtimeBlocked||!props.settings} aria-label={labels.settings.thinking}
                onClick={()=>{void toggleSettings()}}><Icon name="chart" size={14}/>{labels.settings.levels[level as keyof typeof labels.settings.levels]??level}</button>
              <span className="pipa-composer-spacer"/>
              <details name="pipa-compose-tools" className="pipa-toolbar-item pipa-usage-menu">
                <summary aria-label={locale==='ru'?'Контекст и токены':'Context and token usage'}>
                  <span className="pipa-context-ring" style={occupancy!==undefined?{background:`conic-gradient(var(--pipa-unread) ${occupancy}%,var(--border) 0)`}:undefined}/>
                </summary>
                <div className="pipa-toolbar-popup">
                  <b>{locale==='ru'?'Контекст модели':'Model context'}</b>
                  {props.onMemory&&<button type="button" onClick={props.onMemory}>{locale==='ru'?'Память чата':'Chat storage'}</button>}
                  <p>{model?.contextWindow?.toLocaleString(locale)??(locale==='ru'?'Лимит не сообщён':'Limit unavailable')}</p>
                  {observedInput!==undefined&&<p>{locale==='ru'?'Вход последнего ответа: ':'Last reported input: '}{observedInput.toLocaleString(locale)}</p>}
                  {latestUsage?<><p>{labels.activity.tokens(latestUsage.input,latestUsage.output)}</p><p>{labels.activity.cacheRead(latestUsage.cacheRead)} · {labels.activity.cacheWrite(latestUsage.cacheWrite)}</p></>:
                    <p>{locale==='ru'?'Pi пока не сообщил расход.':'Pi has not reported token usage yet.'}</p>}
                  {props.onCompact&&<button type="button" disabled={!canCompact||compactSending||changingBinding}
                    onClick={()=>{setCompactOpen(!compactOpen);setCompactError(undefined)}}>{labels.compact.open}</button>}
                  {compactOpen&&canCompact&&<div role="region" aria-label={labels.compact.confirmation}><p>{labels.compact.description}</p>
                    <button type="button" disabled={compactSending} onClick={()=>{void compact()}}>{labels.compact.start}</button>
                    <button type="button" onClick={()=>setCompactOpen(false)}>{labels.compact.cancel}</button>
                  </div>}
                </div>
              </details>
              {running && (
                <NativeSelect
                  className="composer-send-mode"
                  classNames={{ input: 'composer-mode-input' }}
                  size="xs"
                  aria-label={composer.sendMode}
                  value={selectedMode ?? 'queue'}
                  disabled={props.submitting||hasImages}
                  data={[
                    { value: 'queue', label: composer.modes.queue },
                    { value: 'steer', label: composer.modes.steer, disabled: targetTurnId === undefined },
                    { value: 'follow_up', label: composer.modes.follow_up, disabled: targetTurnId === undefined },
                  ]}
                  onChange={event => {
                    const inputMode = event.currentTarget.value
                    setSendSelection(conversationId && targetTurnId && (inputMode === 'steer' || inputMode === 'follow_up')
                      ? { conversationId, targetTurnId, inputMode }
                      : undefined)
                  }}
                />
              )}

              {currentTurn&&!currentTurn.operation&&currentTurn.status!=='queued'?<>
                {props.draft.trim()&&<button type="submit" className="pipa-quiet-action" disabled={!canSend}>{composer.modes[selectedMode??'queue']}</button>}
                <button type="button" className="pipa-compose-stop" aria-label={composer.stop} title={composer.stop}
                  disabled={!props.connected||props.aborting||currentTurn.status==='cancelling'} onClick={()=>props.onAbort(currentTurn.id)}>
                  <Icon name="square" size={15}/>
                </button>
              </>:<button type="submit" className="pipa-compose-send" aria-label={currentTurn?composer.modes.queue:composer.send}
                title={currentTurn?composer.modes.queue:composer.send} disabled={!canSend}><Icon name="arrow-up" size={17}/></button>}
            </div>
          </div>
        </form>
      )}
      {rewind&&rewind.chatId===conversationId&&<ChatRewindDialog key={rewind.turn.id} conversationId={rewind.chatId} turn={rewind.turn}
        onClose={()=>setRewind(undefined)} onBusy={setRewindBusy} onApplied={result=>{
          props.onRewind?.(result.event);setRewind(undefined);setRewound({chatId:rewind.chatId,message:rewind.turn.message,recoveryPath:result.recoveryPath});
          setUnreadAnchor(undefined);followLatest.current=true;setAway(false)
        }}/>}
    </main>
  )
}

function ChatTurn({ turn,virtualKey, activeAvatar, settings, feed, showPrompt, unreadMarker, searchTarget, canDequeue, onDequeue, onRestoreText, onOpenLink, onSource, onRewind, onOpenChild, onOpenAttachment }: {
  onOpenAttachment?(file:ProjectFileAttachment):void
  onSource?(source:BrowserAnnotation):void
  activeAvatar:boolean; settings?:AgentSettings
  turn: Turn; virtualKey:string;feed?:FeedEntry[]; showPrompt:boolean; onOpenChild?(entry:Extract<FeedEntry,{kind:'child'}>):void; unreadMarker?: RefObject<HTMLDivElement | null>; searchTarget?: RefObject<HTMLLIElement | null>; canDequeue: boolean; onDequeue?(): void
  onRestoreText?(text: string): void; onOpenLink?(href: string): void; onRewind?(turn:Turn):void
}) {
  const { locale } = useInterfaceLocale()
  const labels = chatMessages[locale]
  const words = transcriptCopy[locale]
  const tone: StatusTone = turn.status === 'succeeded' ? 'done' : turn.status === 'failed' ? 'error'
    : turn.status === 'cancelled' || turn.status === 'interrupted' ? 'stopped' : 'active'
  const modeBadge = turn.mode && <span className="chat-turn-mode" title={labels.mode.turn(labels.mode[turn.mode])}>{labels.mode[turn.mode]}</span>
  return (
    <li
      className="turn" data-virtual-key={virtualKey} data-turn-id={turn.id}
      data-status={turn.status}
      data-mode={turn.mode}
      data-history-seq={turn.historySeq}
      data-input-mode={turn.inputMode}
      data-target-turn-id={turn.targetTurnId}
      data-operation={turn.operation}
      data-search-match={searchTarget ? 'true' : undefined}
      aria-current={searchTarget ? 'true' : undefined}
      tabIndex={searchTarget ? -1 : undefined}
      ref={searchTarget}
    >
      {unreadMarker&&<div className="pipa-unread-marker" ref={unreadMarker} data-unread-marker role="separator" aria-label={words.new}><span aria-hidden="true">{words.new}</span></div>}
      {turn.operation === 'compact' ? (
        <>
          {showPrompt&&<article className="message chat-operation">
            <div className="chat-turn-heading"><h2>{labels.compact.title}</h2>{modeBadge}</div>
            <p className="message-details">{labels.compact.status[turn.status]}</p>
            {turn.error&&turn.status!=='cancelled'&&<p className="message-details error-text" role="alert">{turn.error}</p>}
          </article>}
        </>
      ) : (
        <>
          {showPrompt&&<article className="message message-user">
            <div className="chat-turn-heading"><h2>{turn.inputMode ? labels.supplemental.title[turn.inputMode] : labels.user}</h2>{modeBadge}
              {turn.agentRevision!==undefined&&<span className="pp-turn-agent" aria-label={locale==='ru'?'Исполнитель хода':'Turn agent'}>
                <Icon name={turn.agentRevision?'agent':'chat'} size={12}/>
                {turn.agentRevision?turn.agentRevision.name+' · v'+turn.agentRevision.number:'Pi'}
              </span>}
              {onRestoreText && !turn.inputMode && tone !== 'active' && turn.message.trim() &&
                <button type="button" className="pipa-text-button pipa-restore-text" title={words.draftOnly}
                  onClick={() => onRestoreText(turn.message)}>{words.draft}</button>}
              {onRewind && !turn.inputMode && turn.status==='succeeded' && <button type="button" className="pipa-text-button"
                disabled={!turn.rewindable} title={!turn.rewindable?(locale==='ru'?'Нет подтверждённой точки для старой реплики.':'No verified boundary for this message.'):undefined}
                onClick={()=>onRewind(turn)}>{locale==='ru'?'Вернуться сюда':'Rewind here'}</button>}
            </div>
            <MarkdownMessage text={turn.message} onOpenLink={onOpenLink} limitedLabel={words.limited} />
            <Annotations turn={turn} annotations={turn.annotations} onOpenLink={onOpenLink} onSource={onSource} />
            <FileAttachments files={turn.fileAttachments} onOpen={onOpenAttachment} />
            {turn.image&&<SavedImage turn={turn}/>}
            {turn.activity?.imageRemoved&&<RemovedImage/>}
            {turn.inputMode && (
              <p className={turn.error ? 'message-details error-text' : 'message-details'} role={turn.error ? 'alert' : undefined}>
                {labels.supplemental.status[turn.status]}{turn.error ? ` · ${turn.error}` : ''}
              </p>
            )}
            {onDequeue && !turn.inputMode && turn.status === 'queued' && <Button
              className="button button-small"
              type="button"
              variant="default"
              disabled={!canDequeue}
              onClick={onDequeue}
            >{labels.composer.dequeue}</Button>}
          </article>}
          {showPrompt&&!turn.inputMode&&turn.status!=='queued'&&<ReplyAuthor turn={turn} active={activeAvatar} settings={settings}/>}
          {feed!==undefined?<OrderedFeed turn={turn} events={feed} showLegacyPrefix={showPrompt&&!turn.feed?.some(entry=>entry.kind==='prompt')}
            onOpenChild={onOpenChild} onOpenLink={onOpenLink}/>:
            !turn.inputMode && <article className="message message-agent">
            <div className="chat-turn-heading"><StatusBadge label={labels.status[turn.status]} tone={tone} /></div>
            {turn.text && <MarkdownMessage text={turn.text} onOpenLink={onOpenLink} limitedLabel={words.limited} />}
            {turn.error && <p className="message-details error-text" role="alert">{turn.error}</p>}
            <Activity turn={turn} />
          </article>}
        </>
      )}
    </li>
  )
}

function Annotations({ annotations, onRemove, onOpenLink,turn,onEdit,onSource,onShare }: {
  onSource?(source:BrowserAnnotation):void
  onShare?(index:number,checked:boolean):void
  turn?:Turn;onEdit?(index:number,note:string):void
  annotations?: BrowserAnnotation[]; onRemove?(index: number): void; onOpenLink?(href: string): void
}) {
  const { locale } = useInterfaceLocale()
  const labels = chatMessages[locale].attachments
  if (!annotations?.length) return null
  return <div className="chat-annotations pp-annotations" aria-label={labels.annotationsRegion}>
    {annotations.map((item, index) => <section key={item.mark?.id??`${item.documentId}-${index}`} className="chat-annotation" aria-label={labels.annotation}>
      <div className="pipa-annotation-source"><strong title={item.url}>{index+1}. {item.title || item.url}</strong>
        {(onSource||onOpenLink&&messageWebLink(item.url)) && <button className="pipa-text-button" type="button"
          title={item.url} onClick={() => onSource?onSource(item):onOpenLink?.(item.url)}>{transcriptCopy[locale].openSource}</button>}
      </div>
      {item.mark&&(turn?.activity?.removedMarks?.includes(item.mark.id)?<RemovedImage/>:<BrowserMarkCard annotation={item} turn={turn}/>)}
      {onEdit?<textarea aria-label={locale==='ru'?'Текст аннотации':'Annotation text'} value={item.note}
        rows={2} spellCheck maxLength={MAX_ANNOTATION_NOTE} required={!item.mark} aria-invalid={!item.mark&&!item.note.trim()}
        placeholder={item.mark?(locale==='ru'?'Комментарий (необязательно)':'Optional comment'):undefined}
        onChange={e=>onEdit(index,e.currentTarget.value)}/>:item.note?<p>{item.note}</p>:null}
      {item.quote && <blockquote>{item.quote}</blockquote>}
      {onRemove&&<div className="pp-mark-actions">
        {item.mark&&onShare&&<Checkbox size="xs" label={locale==='ru'?'Передать PNG модели':'Send PNG to model'}
          checked={!!item.sendImage} onChange={event=>onShare(index,event.currentTarget.checked)}/>}
        <Button variant="default" className="button button-small" type="button" onClick={() => onRemove(index)}>{labels.removeAnnotation}</Button>
      </div>}
    </section>)}
  </div>
}

function FileAttachments({ files, onRemove, onOpen }: { files?: ProjectFileAttachment[]; onOpen?(file:ProjectFileAttachment):void; onRemove?(index: number): void }) {
  const { locale } = useInterfaceLocale()
  const labels = chatMessages[locale].attachments
  if (!files?.length) return null
  return <div className="chat-annotations" aria-label={labels.filesRegion}>
    {files.map((file, index) => {
      const path = file.segments.join('/')
      return <section className="chat-annotation pp-chat-file" aria-label={labels.file} key={(file.local?'local:':'')+path}>
        <details><summary><bdi>{path}</bdi>{file.local&&(locale==='ru'?' · с устройства':' · local file')}</summary><pre className="chat-file-content">{file.text}</pre></details>
        {!file.local && onOpen && <button className="pipa-text-button" type="button" onClick={()=>onOpen(file)}>
          {locale==='ru'?'Открыть файл проекта':'Open project file'}
        </button>}
        {onRemove && <button className="pipa-quiet-action" type="button" onClick={() => onRemove(index)}
          aria-label={labels.removeFile} title={labels.removeFile}><Icon name="close" size={15}/></button>}
      </section>
    })}
  </div>
}

function Activity({ turn }: { turn: Turn }) {
  const { locale } = useInterfaceLocale()
  const labels = chatMessages[locale].activity
  const words = transcriptCopy[locale]
  const activity = turn.activity
  if (!activity) return null
  const active = turn.status === 'running' || turn.status === 'cancelling'
  return <div className="chat-activity" aria-label={labels.region}>
    {activity.tools.length > 0 && <ul className="pipa-action-feed" aria-label={labels.tools}>
      {activity.tools.map(tool => {
        const label = tool.browserOutcome ? labels.browser[tool.browserOutcome]
          : tool.status === 'succeeded' ? labels.done : tool.status === 'failed' ? labels.failed
          : tool.status === 'running' && active ? labels.working : labels.unknown
        const group = classifyTool(tool)
        const tone: StatusTone = tool.browserOutcome
          ? tool.browserOutcome === 'applied' ? 'done' : tool.browserOutcome === 'rejected' || tool.browserOutcome === 'stale_ref' ? 'error' : 'stopped'
          : tool.status === 'succeeded' ? 'done' : tool.status === 'failed' ? 'error' : active && tool.status === 'running' ? 'active' : 'stopped'
        return <li key={tool.id} data-action-group={group}>
          <div className="pipa-action-kind"><strong>{words[group]}</strong><code>{tool.name}</code></div>
          <StatusBadge label={label} tone={tone}/>
        </li>
      })}
    </ul>}
    {activity.usage && <p>{labels.tokens(activity.usage.input, activity.usage.output)}
      {activity.usage.cacheRead > 0 ? ` · ${labels.cacheRead(activity.usage.cacheRead)}` : ''}
      {activity.usage.cacheWrite > 0 ? ` · ${labels.cacheWrite(activity.usage.cacheWrite)}` : ''}</p>}
  </div>
}

function ThinkingBlock({display,turn,seq}:{display:ThinkingDisplay;turn:Turn;seq:number}){
  const {locale}=useInterfaceLocale()
  const evidence=turnEvidence(turn)
  const phase=evidence.phases.find(item=>item.seq===seq)
  const live=evidence.live && phase?.seq===evidence.phases.at(-1)?.seq
  const [override,setOverride]=useState<boolean>()
  const expanded=override??live
  const body=useRef<HTMLDivElement>(null)
  const follow=useRef(true)
  const ru=locale==='ru'
  const title=live?(ru?'Pi размышляет…':'Pi is thinking…'):chatMessages[locale].activity.thinking
  useLayoutEffect(()=>{
    if(live && expanded && follow.current && body.current)body.current.scrollTop=body.current.scrollHeight
  },[display.text,live,expanded])
  return <section className="pp-thinking" data-feed="thinking" data-seq={seq} data-live={live}>
    <button type="button" aria-expanded={expanded} aria-label={title} onClick={()=>setOverride(!expanded)}>
      <Icon name={expanded?'chevron-down':'chevron-right'} size={14}/>
      <strong>{title}</strong>
      {phase?.ms!==undefined&&<small>{(phase.ms/1000).toLocaleString(locale,{maximumFractionDigits:1})}{ru?' с':' s'}</small>}
      {!expanded&&<span>{display.text.trim()}</span>}
    </button>
    {expanded&&<div className="pp-thinking-text" ref={body} tabIndex={0} onScroll={event=>{
      const el=event.currentTarget
      follow.current=el.scrollHeight-el.scrollTop-el.clientHeight<20
    }}>{display.text}{display.truncated&&<small>{ru?'Показано начало длинного рассуждения.':'Only the beginning of this long reasoning block is shown.'}</small>}</div>}
  </section>
}

function ExecutionOverview({turn,seq}:{turn:Turn;seq:number}){
  const {locale}=useInterfaceLocale()
  const ref=useRef<HTMLDivElement>(null)
  const view=useRef<ReturnType<typeof mountExecutionOverview>|null>(null)
  useLayoutEffect(()=>{
    if(!ref.current)return
    const mounted=mountExecutionOverview(ref.current,turnEvidence(turn),locale)
    view.current=mounted
    return ()=>{mounted.destroy();view.current=null}
  },[turn.id,seq])
  useLayoutEffect(()=>{view.current?.update(turnEvidence(turn),locale)},[turn,locale])
  return <div ref={ref} data-feed="progress" data-seq={seq}/>
}

function OrderedFeed({turn,events,showLegacyPrefix,onOpenChild,onOpenLink}:{
  turn:Turn;events:readonly FeedEntry[];showLegacyPrefix:boolean;onOpenChild?(entry:Extract<FeedEntry,{kind:'child'}>):void;onOpenLink?(href:string):void
}){
  const {locale}=useInterfaceLocale()
  const labels=chatMessages[locale], t=labels.activity, words=transcriptCopy[locale]
  const parts=events.filter(event=>event.kind!=='prompt'&&(event.kind!=='state'||event.status!=='queued'))
  const whole=turn.feed??[]
  const facts=timeline(whole),pairs=groupNeighbors(events)
  const firstText=whole.find(entry=>entry.kind==='text')
  const legacyPrefix=showLegacyPrefix?turn.text.slice(0,firstText?.start??turn.text.length):''
  if(!parts.length&&!legacyPrefix)return null
  const childName=locale==='ru'?'Открыть чат субагента':'Open subagent chat'
  const childButton=(child:Extract<FeedEntry,{kind:'child'}>)=>onOpenChild
    ? <button type="button" className="pipa-text-button pp-child-entry" onClick={()=>onOpenChild(child)}>
        <Icon name="branch" size={15}/>{childName}<span aria-hidden="true"> · {child.conversationId.slice(0,8)}</span><Icon name="chevron-right" size={14}/>
      </button>
    : null
  return <article className="message-agent pipa-orchestrated" aria-label={t.region}>
    {legacyPrefix&&<section className="pipa-answer-stream" data-feed="legacy-text">
      <MarkdownMessage text={legacyPrefix} onOpenLink={onOpenLink} limitedLabel={words.limited}/>
    </section>}
    {parts.map(source=>{
    if(pairs.merged.has(source.seq))return null
    const entry=pairs.endByStart.get(source.seq)??source
    if(entry.kind==='text')return <section key={entry.seq} className="pipa-answer-stream" data-feed="text" data-seq={entry.seq}>
      <h2 className="sr-only">Pi</h2><MarkdownMessage text={turn.text.slice(entry.start,entry.end)} onOpenLink={onOpenLink} limitedLabel={words.limited}/>
    </section>
    if(entry.kind==='thinking'&&entry.display?.text.trim())return <ThinkingBlock key={source.seq} turn={turn} seq={source.seq} display={entry.display}/>
    if(entry.kind==='thinking'||entry.kind==='usage')return <ExecutionOverview key={source.seq} turn={turn} seq={source.seq}/>
    if(entry.kind==='capture'){
      if(entry.removed)return <RemovedImage key={entry.seq}/>
      const result=whole.findLast(item=>item.kind==='tool'&&(item.tool.name==='browser_headless'||
        (entry.view?.mode&&item.tool.name==='browser_screenshot'))&&item.tool.callKey===entry.capture.callKey)
      const delivery=result?.kind!=='tool'?undefined:result.tool.status!=='succeeded'?'pending':
        result.tool.outputSummary?.imageParts?'image':'text'
      return <BrowserCaptureCard key={entry.seq} capture={entry.capture} delivery={delivery} view={entry.view}/>
    }
    if(entry.kind==='tool'){
      const tool=entry.tool,group=classifyTool(tool)
      const child=tool.callKey&&facts.childByKey.get(tool.callKey)
      const icon=({browser:'globe',command:'command',read:'file',change:'write',delegation:'branch',question:'chat',external:'flow',other:'controls'} as const)[group]
      const finish=facts.ends.get(tool.id),hasEnded=!!finish&&finish.seq>source.seq
      const status=tool.browserOutcome?t.browser[tool.browserOutcome]:
        tool.status==='running'?hasEnded?(locale==='ru'?'Результат ниже':'Result below'):
          turn.status==='running'?(locale==='ru'?'В работе':'Running'):(locale==='ru'?'Нет подтверждения':'Unconfirmed'):tool.status==='succeeded'?t.done:tool.status==='failed'?t.failed:t.unknown
      const matching=facts.starts.get(tool.id)
      const earlier=matching?.kind==='tool'?matching.tool.inputSummary:undefined
      const ru=locale==='ru',inputs=inputLines(tool.inputSummary??earlier,locale),outputs=outputLines(tool.outputSummary,locale)
      const lines=(items:typeof inputs)=>items.length?items.map(row=>row.name+': '+row.value).join('\n'):
        (ru?'Нет сохранённых значений.':'No saved values.')
      const inputText=lines(inputs)
      const outputText=tool.status==='running'?hasEnded?(ru?'Результат ниже по ленте.':'Result further down the timeline.'):
        ['running','queued','cancelling'].includes(turn.status)?(ru?'Ожидаем результат.':'Waiting for result.'):
        (ru?'Результат не подтверждён.':'Result not confirmed.'):lines(outputs)
      const time=tool.occurredAt?new Date(tool.occurredAt).toLocaleTimeString(locale,{hour:'2-digit',minute:'2-digit',second:'2-digit'}):undefined
      const duration=tool.durationMs!==undefined?(tool.durationMs<1000?tool.durationMs+' ms':(tool.durationMs/1000).toLocaleString(locale,{maximumFractionDigits:1})+' s'):undefined
      const failure=tool.failure==='stopped'?(ru?'Ход остановлен, исход не подтверждён.':'Turn stopped; the outcome was not confirmed.'):
        tool.failure==='not_confirmed'?(ru?'Исход не подтверждён. Не повторяйте автоматически.':'Outcome unconfirmed. Do not replay automatically.'):
        tool.failure==='failed'?(ru?'Инструмент подтвердил ошибку.':'The tool reported an error.'):undefined
      const primary=inputs.find(row=>!['Операция','Operation','Скрыто','Omitted'].includes(row.name))
      return <div key={source.seq} className="pp-trace" data-result={tool.status} data-start={source.seq}><details className="pipa-feed-detail"  data-feed={tool.status==='running'?'tool-start':'tool-result'} data-seq={entry.seq} data-action-group={group}>
        <summary><span><Icon name={icon} size={14}/> <strong>{words[group]}</strong>{' '}<code>{tool.name}</code>
          {primary&&<span className="pp-trace-hint">{' · '}{primary.name}: {primary.value}</span>}
        </span><small>{status}</small><Icon size={13} name="chevron-right"/></summary>
        <div className="pipa-feed-disclosure pipa-audit-values">
          <p>#{source.seq}{source.seq!==entry.seq?' → #'+entry.seq:''}{time?' · '+time:''}{duration?' · '+duration:''}{failure?' · '+failure:''}</p>
          <section><strong>{ru?'Вход':'Input'}</strong><pre>{inputText}</pre></section>
          <section><strong>{ru?'Результат':'Result'}</strong><pre>{outputText}</pre></section>
          <CopyText text={inputText+'\n\n'+outputText}/>
        </div>
      </details>
        {(tool.name==='browser_screenshot'||tool.name==='browser_headless')&&tool.status==='failed'&&tool.outputSummary?.captureIssue&&
          <p className="pp-capture-action">{captureText(tool.outputSummary.captureIssue,locale)}</p>}
        {tool.name==='subagent'&&source.kind==='tool'&&source.tool.status==='running'&&(child?childButton(child):<small>{ru?
          hasEnded?'Дочерняя сессия не создана':'Подключение сессии…':hasEnded?'No child session was created':'Connecting the session…'}</small>)}
      </div>
    }
    if(entry.kind==='child'){
      // Prefer the earlier start card once it arrives. A real binding can precede its stdio start notification.
      if(facts.startedChildren.has(entry.callKey))return null
      return <div key={entry.seq} className="pipa-feed-action" data-feed="child" data-seq={entry.seq}>{words.delegation}{childButton(entry)}</div>
    }
    if(entry.kind==='limit'){
      const offset=whole.reduce((at,item)=>item.kind==='text'?Math.max(at,item.end):at,0)
      return <section key={entry.seq} data-feed="limit"><p className="pipa-feed-status">{locale==='ru'?
        'Детали сверх лимита. Ниже оставшийся текст ответа.':'Event limit reached. The remaining reply text follows.'}</p>
        {offset<turn.text.length&&<MarkdownMessage text={turn.text.slice(offset)} onOpenLink={onOpenLink} limitedLabel={words.limited}/>}</section>
    }
    return entry.kind==='state'?<p key={entry.seq} data-feed="state" data-seq={entry.seq}
      className={entry.status==='failed'?'pipa-feed-status error-text':'pipa-feed-status'}>{labels.status[entry.status]}
      {(entry.status==='failed'||entry.status==='interrupted')&&turn.error?' · '+turn.error:''}</p>:null
  })}</article>
}
