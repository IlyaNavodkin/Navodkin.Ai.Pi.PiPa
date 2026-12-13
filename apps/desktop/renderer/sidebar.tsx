import { Dialog, DialogActions } from './ui/dialog'
import {CollapsedDock} from './workspace-layout'
import {useContext,useEffect,useMemo,useRef,useState} from 'react'
import {Menu,TextInput} from '@mantine/core'
import {validFolderName,validWorkspaceTitle} from '../../../packages/contracts'
import type {Conversation,Project,Turn} from '../../../packages/contracts'
import type {ChatHistoryHits} from '../../../packages/contracts/chat-history-page'
import type {ShelfEntry,ShelfKind,ShelfRequest} from '../../../packages/contracts/workspace-shelf'
import type {WorkflowRunSummary} from '../../../packages/contracts/workflow-run'
import {searchHistory,type HistorySearchResult} from './history-search'
import {interfaceMessages} from './locale-messages'
import {inSettings} from './workspace-history'
import {useInterfaceLocale} from './locale-provider'
import {ProjectFold} from './ui/project-fold'
import {PaneTabs} from './ui/pane-tabs'
import {ProjectChatList,type ChatRowPresentation} from './project-chat-list'
import {sessionCopy,SessionRow} from './ui/session-row'
import {projectChatRows,sessionOrder,shelfKey} from './ui/session-order'
import {runAttention,runExecution,type ReadMarks} from './ui/workbench-state'
import './history-search.css'
import {Icon} from './ui/lucide'

type Change=Extract<ShelfRequest,{type:'workspace.shelf.change'}>
export type NavTab='chats'|'runs'
interface SidebarProps {
  projects: Project[]
  hiddenProjects: Project[]
  onRestoreProject(id:string): void
  conversations: readonly Conversation[]
  history: readonly Turn[]
  attention?: ReadonlyMap<string, ChatRowPresentation>
  questionCount: number
  runs: readonly WorkflowRunSummary[]
  runError: boolean
  shelf: ReadonlyMap<string,ShelfEntry>
  reads: ReadMarks
  tab: NavTab
  selectedProjectId?: string
  selectedConversationId?: string
  selectedRunId?: string
  navigationDisabled: boolean
  screen: WorkspaceScreen
  onTab(tab:NavTab):void
  onSelectScreen(screen:WorkspaceScreen): void
  onExitSettings?():void
  onOpenProject(folderName?:string): Promise<boolean>
  pinnedProjects: string[]
  onPinProject(id:string): void
  onHideProject(id:string): void
  onRename(kind:'project'|'chat',id:string,title:string): Promise<void>
  onMemory?(id:string):void
  memoryOpen?:boolean
  onManageStorage?():void
  onSelectProject(id:string): void
  onCreateWorktree?(): void
  onNewChat(): void
  onSelectChat(projectId:string,id:string,turnId?:string): void
  onSelectRun(run:WorkflowRunSummary):void
  onChange(request:Change):Promise<void>
  onDeleted(id:string):void
  onRefresh():void
}

const icons = {chats:'chat',runs:'play',requests:'inbox',agents:'agent',workflows:'flow',examples:'flow',usage:'chart',logs:'log',settings:'controls'} as const
export type WorkspaceScreen = keyof typeof icons
export const screens=(Object.keys(icons) as WorkspaceScreen[]).map(id=>({id,icon:icons[id],label:interfaceMessages.ru.sidebar.screens[id]}))

const sidebarCopy={
  ru:{chats:'Чаты',runs:'Воркфлоу',sessions:'Сессии по проектам',newRun:'Открыть запуски',noneChat:'Нет чатов',noneRun:'Нет запусков',
    newProject:'Новый проект',create:'Создать папку',folder:'Имя папки',choose:'Выбрать расположение…',
    invalid:'Укажите допустимое имя папки Windows без пути.',name:'Название',rename:'Переименовать',save:'Сохранить',
    hide:'Убрать из списка',hidden:'Скрытые проекты',explain:'Файлы, чаты и запуски сохранятся. Вернуть проект можно через «Скрытые проекты» в настройках.',
    noneProject:'Откройте папку проекта.',searchRuns:'Найти запуск',refresh:'Обновить',loadError:'Список запусков не обновился.',
    active:'В работе',waiting:'Ждёт пользователя',stopped:'Остановлен',done:'Готово',error:'Ошибка',quiet:'Не начат',unread:'Непрочитано',
    worktree:'Новая рабочая копия',failed:'Не удалось изменить список.'},
  en:{chats:'Chats',runs:'Workflows',sessions:'Sessions by project',newRun:'Open runs',noneChat:'No chats',noneRun:'No runs',
    newProject:'New project',create:'Create folder',folder:'Folder name',choose:'Choose location…',
    invalid:'Enter a valid Windows folder name without a path.',name:'Name',rename:'Rename',save:'Save',
    hide:'Remove from list',hidden:'Hidden projects',explain:'Files, chats and runs will be kept. Restore the project from Hidden projects in settings.',
    noneProject:'Open a project folder.',searchRuns:'Find a run',refresh:'Refresh',loadError:'Could not refresh runs.',
    active:'Running',waiting:'Waiting for you',stopped:'Stopped',done:'Done',error:'Failed',quiet:'Idle',unread:'Unread',
    worktree:'New worktree',failed:'Could not update the list.'},
} as const

export function Sidebar(props:SidebarProps){
  const count=props.questionCount+props.runs.filter(run=>run.status==='waiting_approval').length
  const badge=count>0?<span className="pp-request-count" aria-hidden="true">{count}</span>:null
  const {locale,text:{sidebar:labels}}=useInterfaceLocale(),t=sidebarCopy[locale],actions=sessionCopy[locale]
  const [query,setQuery]=useState('')
  const [dialog,setDialog]=useState<{kind:'create'}|{kind:'project'|'chat'|'hide';id:string;title:string}>()
  const [name,setName]=useState('')
  const [expanded,setExpanded]=useState<ReadonlySet<string>>(()=>new Set(props.selectedProjectId?[props.selectedProjectId]:[]))
  const [confirm,setConfirm]=useState<{id:string;title:string;token:string}>()
  const [showHidden,setShowHidden]=useState(false)
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState<string>()
  const pending=useRef(false)
  const searchInput=useRef<HTMLInputElement>(null)
  useEffect(()=>{
    const id=props.selectedProjectId
    if(id)setExpanded(current=>current.has(id)?current:new Set([...current,id]))
  },[props.selectedProjectId])
  useEffect(()=>setQuery(''),[props.tab])
  const activeChats=props.conversations
  const searching=query.trim().length>0
  const [matches,setMatches]=useState<{query:string;hits:ChatHistoryHits['hits']}>()
  useEffect(()=>{
    const needle=query.trim()
    if(!needle||!searching||props.tab!=='chats')return
    let active=true
    const timer=setTimeout(()=>{
      void window.piPa.request({type:'chat.history.search',query:needle}).then(value=>{
        if(active&&'kind'in value&&value.kind==='chat_history_hits')setMatches({query:needle,hits:value.hits})
      },()=>undefined)
    },150)
    return()=>{active=false;clearTimeout(timer)}
  },[query,searching,props.tab])
  const chatResults=useMemo(()=>{
    if(props.tab!=='chats'||!searching)return []
    const titles=searchHistory(props.projects,activeChats,[],query)
    const remote=matches?.query===query.trim()?matches?.hits:[]
    for(const hit of remote??[]){
      const chat=activeChats.find(c=>c.id===hit.conversationId),project=props.projects.find(p=>p.id===chat?.projectId)
      if(chat&&project)titles.push({...hit,title:chat.title,projectId:project.id,projectTitle:project.title})
    }
    return titles.slice(0,24)
  },[props.tab,searching,props.projects,activeChats,matches,query])

  function edit(next: NonNullable<typeof dialog>){
    setName(next.kind==='create'?'':next.title)
    setError(undefined)
    setDialog(next)
  }
  async function apply(action: typeof dialog){
    if(pending.current)return
    pending.current=true
    setBusy(true)
    setError(undefined)
    try {
      if(!action||action.kind==='create'){
        if(await props.onOpenProject(action ? name.trim() : undefined))setQuery('')
      }else if(action.kind==='hide')props.onHideProject(action.id)
      else await props.onRename(action.kind,action.id,name.trim())
      setDialog(undefined)
    }catch(failure){
      setError(failure instanceof Error ? failure.message.replace(/^Error invoking remote method '[^']+': (Error: )?/,'') : t.failed)
    }finally{pending.current=false;setBusy(false)}
  }

  function chooseHistory(result:HistorySearchResult){
    setQuery('')
    if(!('turnId' in result))searchInput.current?.focus()
    if(result.kind==='project')props.onSelectProject(result.projectId)
    else props.onSelectChat(result.projectId,result.conversationId,'turnId' in result?result.turnId:undefined)
  }
  async function change(request:Change){
    if(pending.current)return
    pending.current=true;setBusy(true);setError(undefined)
    try{await props.onChange(request);setConfirm(undefined)}
    catch(failure){setError(failure instanceof Error?failure.message:t.failed)}
    finally{pending.current=false;setBusy(false)}
  }
  function prepare(kind:ShelfKind,projectId:string,id:string,action:Change['action']){
    void change({type:'workspace.shelf.change',kind,projectId,id,action})
  }
  async function removeChat(id:string,title:string,token?:string){
    if(pending.current)return
    pending.current=true;setBusy(true);setError(undefined)
    const selection={mode:'delete-chat' as const,chatIds:[id],objectIds:[]}
    try {
      if(!token){
        const plan=await window.piPa.request({type:'memory.preview',selection})
        if(!('kind' in plan)||plan.kind!=='memory.plan')throw Error(t.failed)
        if(plan.rows[0]?.skipped)throw Error(plan.rows[0].skipped)
        setConfirm({id,title,token:plan.token})
      }else{
        setConfirm(undefined)
        const result=await window.piPa.request({type:'memory.clear',selection,token})
        if(!('kind' in result)||result.kind!=='memory.result'||result.outcome!=='applied'){
          throw Error(locale==='ru'?'Удаление не подтверждено. Проверьте список чатов.':'Deletion not confirmed. Check the chat list.')
        }
      }
    }catch(failure){setError(failure instanceof Error?failure.message:t.failed)}
    finally{pending.current=false;setBusy(false);if(token)props.onDeleted(id)}
  }

  function folderList(tab:NavTab){
    if(tab==='chats'&&searching)return <section className="history-results" aria-label={labels.searchHistory}>
      {!chatResults.length?<p className="pipa-tree-empty" role="status">{labels.noMatches}</p>:
        <ul aria-label={labels.searchResults}>{chatResults.map(result=>(
          <li key={result.kind+':'+('turnId' in result?result.turnId:'conversationId' in result?result.conversationId:result.projectId)}>
            <button type="button" className="history-result" onClick={()=>chooseHistory(result)}>
              <span className="history-result-title">{result.title}</span>
              <span className="history-result-meta">{'projectTitle' in result?result.projectTitle+' · ':''}{labels.searchKinds[result.kind]}</span>
              {'snippet' in result&&<span className="history-result-snippet">{result.snippet}</span>}
            </button>
          </li>
        ))}</ul>}
      </section>
    return <>
      {!props.projects.length&&<p className="pipa-tree-empty">{t.noneProject}</p>}
      {tab==='runs'&&props.runError&&<p className="pipa-tree-empty" role="alert">{t.loadError} <button type="button" onClick={props.onRefresh} className="pipa-quiet-action">{t.refresh}</button></p>}
      <ul className="project-list" onKeyDown={event=>{
        if(!['ArrowDown','ArrowUp','Home','End'].includes(event.key))return
        const buttons=Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-slot="accordion-trigger"]:not(:disabled)'))
        const index=buttons.findIndex(button=>button===event.target)
        if(index<0)return
        event.preventDefault()
        buttons[event.key==='Home'?0:event.key==='End'?buttons.length-1:(index+(event.key==='ArrowDown'?1:-1)+buttons.length)%buttons.length]?.focus()
      }}>
        {props.projects.map(project=>{
          const selected=project.id===props.selectedProjectId,opened=expanded.has(project.id)
          const chats=projectChatRows(activeChats,project.id,props.shelf,props.selectedConversationId)
          const runs=sessionOrder(props.runs,project.id,'run',props.shelf,run=>run.updatedAt)
            .filter(run=>!searching||run.workflowName.toLocaleLowerCase(locale).includes(query.trim().toLocaleLowerCase(locale)))
          const pinned=props.pinnedProjects.includes(project.id)
          return <li key={project.id}>
            <ProjectFold label={project.title} hint={project.root} expanded={opened} current={selected} disabled={props.navigationDisabled}
              actions={<>
                {pinned&&<span className="pipa-pin-mark" title={actions.unpin}><Icon name="pin" size={13}/></span>}
                <Menu position="bottom-end" withinPortal transitionProps={{duration:0}}>
                  <Menu.Target><button type="button" className="pipa-quiet-action" disabled={props.navigationDisabled}
                    aria-label={actions.actions+': '+project.title}><Icon name="more" size={15}/></button></Menu.Target>
                  <Menu.Dropdown className="pipa-menu-surface">
                    <Menu.Item leftSection={<Icon name="pin"/>} onClick={()=>props.onPinProject(project.id)}>{pinned?actions.unpin:actions.pin}</Menu.Item>
                    <Menu.Item leftSection={<Icon name="write"/>} onClick={()=>edit({kind:'project',id:project.id,title:project.title})}>{t.rename}</Menu.Item>
                    <Menu.Item leftSection={<Icon name="folder"/>} onClick={()=>edit({kind:'hide',id:project.id,title:project.title})}>{t.hide}</Menu.Item>
                  </Menu.Dropdown>
                </Menu>
              </>} onToggle={()=>{
              setExpanded(previous=>{ const next=new Set(previous);if(opened&&selected)next.delete(project.id);else next.add(project.id);return next })
              if(!selected)props.onSelectProject(project.id)
            }}>
              {tab==='chats'?(chats.length
                ?<ProjectChatList project={project} conversations={chats} attention={props.attention}
                  onRename={chat=>edit({kind:'chat',id:chat.id,title:chat.title})}
                  onMemory={props.onMemory}
                  shelf={props.shelf} onShelf={(chat,action)=>action==='delete'?void removeChat(chat.id,chat.title):prepare('chat',project.id,chat.id,action)}
                  currentChatId={selected&&props.screen==='chats'?props.selectedConversationId:undefined}
                  disabled={props.navigationDisabled} onSelectChat={id=>props.onSelectChat(project.id,id)}/>
                :<p className="pipa-tree-empty">{t.noneChat}</p>)
                :runs.length?<ul className="chat-list pipa-run-tree" aria-label={t.runs+': '+project.title}>
                  {runs.map(run=>{
                    const info=props.shelf.get(shelfKey('run',run.id)),tone=runExecution(run.status)
                    return <SessionRow key={run.id} title={run.workflowName} reference={'#'+run.id.slice(0,8)} current={props.screen==='runs'&&run.id===props.selectedRunId}
                      updatedAt={run.updatedAt} pinned={info?.pinned} status={{tone,label:t[tone],
                        ...(props.reads[shelfKey('run',run.id)]!==runAttention(run)?{unread:t.unread}:{})}}
                      onSelect={()=>props.onSelectRun(run)} disabled={props.navigationDisabled}
                      onPin={()=>prepare('run',project.id,run.id,info?.pinned?'unpin':'pin')}/>
                  })}
                </ul>:<p className="pipa-tree-empty">{t.noneRun}</p>}
            </ProjectFold>
          </li>
        })}
      </ul>
    </>
  }

  const expand=useContext(CollapsedDock)
  if(expand) {
    const quick=props.projects.flatMap(p=>projectChatRows(activeChats,p.id,props.shelf,props.selectedConversationId))
    const title=locale==='ru'?'Быстрый доступ к сессиям':'Quick sessions'
    return <aside className="dock-rail" aria-label={labels.projectsAndChats}>
      <Menu withinPortal position="right-start" width="min(290px,80vw)" returnFocus>
        <Menu.Target><button type="button" aria-label={title} title={title}><Icon name="chat"/></button></Menu.Target>
        <Menu.Dropdown className="pipa-menu-surface pp-session-menu">
          <Menu.Label>{title}</Menu.Label>
          {quick.map(c=><Menu.Item key={c.id} disabled={props.navigationDisabled} onClick={()=>props.onSelectChat(c.projectId,c.id)}>
            <bdi>{c.title}</bdi><small>{props.projects.find(p=>p.id===c.projectId)?.title}</small>
          </Menu.Item>)}
          <Menu.Item onClick={expand}>{labels.projectsAndChats}</Menu.Item>
        </Menu.Dropdown>
      </Menu>
      {props.selectedProjectId&&<button type="button" aria-label={labels.newChat} title={labels.newChat} disabled={props.navigationDisabled} onClick={props.onNewChat}><Icon name="write"/></button>}
      <nav aria-label={labels.sections}>
        {(['runs','requests','agents','workflows','settings'] as const).map(screen=><button type="button" key={screen}
          title={labels.screens[screen]} aria-label={labels.screens[screen]} aria-description={screen==='requests'&&count?String(count):undefined} aria-current={props.screen===screen?'page':undefined}
          onClick={()=>{props.onSelectScreen(screen);if(screen==='settings')expand()}}><Icon name={icons[screen]}/>{screen==='requests'&&badge}</button>)}
      </nav>
    </aside>
  }
  if(inSettings(props.screen))return <aside className="sidebar pp-settings-sidebar" aria-label={labels.screens.settings}>
    <nav aria-label={labels.screens.settings}>
      <button type="button" aria-current={props.screen==='settings'&&!props.memoryOpen?'page':undefined} className="pipa-quiet-action" onClick={()=>props.onSelectScreen('settings')}>
        <Icon name="controls" size={15}/>{locale==='ru'?'Основные':'General'}
      </button>
      {props.onManageStorage&&<button type="button" aria-current={props.memoryOpen?'page':undefined} className="pipa-quiet-action" onClick={props.onManageStorage}>
        <Icon name="inbox" size={15}/>{locale==='ru'?'Память чатов':'Chat storage'}
      </button>}
      {(['examples','usage','logs'] as const).map(screen=><button type="button" key={screen} className="pipa-quiet-action"
        aria-current={props.screen===screen?'page':undefined} onClick={()=>props.onSelectScreen(screen)}>
        <Icon name={icons[screen]} size={15}/>{labels.screens[screen]}
      </button>)}
      <button type="button" className="pipa-quiet-action" onClick={()=>{setError(undefined);setShowHidden(true)}}><Icon name="clock" size={15}/>{actions.removed}</button>
    </nav>
    <button type="button" className="pipa-quiet-action settings-back" onClick={props.onExitSettings}>
      <Icon name="chevron-right" size={15}/>{locale==='ru'?'Выйти из настроек':'Back to workspace'}
    </button>
    {showHidden&&<Dialog opened wide busy={busy} icon="folder" title={actions.removed} onClose={()=>{if(!busy)setShowHidden(false)}}>
      <div className="pipa-shelf-dialog pp-hidden-projects">
        {!props.hiddenProjects.length&&<p>{actions.none}</p>}
        {props.hiddenProjects.length>0&&<>
          <strong>{t.hidden}</strong>
          <ul className="pipa-hidden-list">{props.hiddenProjects.map(item=><li key={item.id}>
            <div><bdi>{item.title}</bdi><small>{item.root}</small></div>
            <button type="button" className="pipa-quiet-action" disabled={busy||props.navigationDisabled}
              onClick={()=>{setShowHidden(false);setQuery('');props.onRestoreProject(item.id)}}>{actions.restore}</button>
          </li>)}</ul>
        </>}
        {error&&<p className="error-text" role="alert">{error}</p>}
      </div>
    </Dialog>}
  </aside>
  return <aside className="sidebar pipa-session-sidebar" aria-label={labels.projectsAndChats}>
    <header className="pipa-sidebar-top">
      <h2 className="sr-only">{labels.projects}</h2>
      <Menu position="bottom-start" withinPortal>
        <Menu.Target><button type="button" className="pipa-quiet-action pipa-new-project" disabled={props.navigationDisabled||busy}>
          <Icon name="plus" size={15}/>{t.newProject}</button></Menu.Target>
        <Menu.Dropdown className="pipa-menu-surface">
          <Menu.Item leftSection={<Icon name="folder"/>} onClick={()=>{void apply(undefined)}}>{labels.openFolder}</Menu.Item>
          <Menu.Item leftSection={<Icon name="plus"/>} onClick={()=>edit({kind:'create'})}>{t.create}</Menu.Item>
        </Menu.Dropdown>
      </Menu>
      <button type="button" className="pipa-quiet-action" disabled={props.navigationDisabled||busy} aria-label={labels.openFolder} title={labels.openFolder} onClick={()=>{void apply(undefined)}}><Icon name="folder" size={15}/></button>
    </header>
    <div className="pipa-sidebar-tools">
      <TextInput spellCheck ref={searchInput} className="sidebar-search" size="xs" leftSection={<Icon name="search" size={14}/>} aria-label={props.tab==='runs'?t.searchRuns:labels.searchProjectsAndChats}
        placeholder={props.tab==='runs'?t.searchRuns:labels.searchHistory} maxLength={160} value={query} onChange={event=>setQuery(event.currentTarget.value)}
        onKeyDown={event=>{if(event.nativeEvent.isComposing)return
          if(event.key==='Escape'&&query){event.preventDefault();setQuery('')}
          if(event.key==='Enter'&&chatResults[0]){event.preventDefault();chooseHistory(chatResults[0])}
        }}/>
      {props.selectedProjectId&&<div className="pipa-secondary-actions">
        {props.tab==='chats'?<>
          <button type="button" className="pipa-quiet-action" disabled={props.navigationDisabled} onClick={props.onNewChat}><Icon name="write" size={15}/>{labels.newChat}</button>
        </>:<button type="button" className="pipa-quiet-action" disabled={props.navigationDisabled} onClick={()=>props.onSelectScreen('runs')}>{t.newRun}</button>}
        {props.onCreateWorktree&&<button type="button" className="pipa-quiet-action pipa-action-icon project-worktree-create" disabled={props.navigationDisabled}
          aria-label={t.worktree} title={t.worktree} onClick={props.onCreateWorktree}><Icon name="flow" size={15}/></button>}
      </div>}
    </div>
    {error&&!dialog&&!confirm&&!showHidden&&<p className="pipa-tree-empty error-text" role="alert">{error}</p>}
    {dialog&&<Dialog opened busy={busy} icon="folder" title={dialog.kind==='create'?t.create:dialog.kind==='hide'?t.hide:t.rename}
      onClose={()=>{if(!busy)setDialog(undefined)}}>
      <form className="pipa-shelf-dialog" onSubmit={event=>{event.preventDefault();void apply(dialog)}}>
        {dialog.kind==='hide'?<><strong><bdi>{dialog.title}</bdi></strong><p>{t.explain}</p></>:
          <TextInput data-autofocus label={dialog.kind==='create'?t.folder:t.name} maxLength={120} value={name}
            error={dialog.kind==='create'&&name&&!validFolderName(name.trim())?t.invalid:undefined}
            disabled={busy} onChange={event=>setName(event.currentTarget.value)}/>}
        {error&&<p className="error-text" role="alert">{error}</p>}
        <DialogActions>
          <button type="button" className="button" disabled={busy} onClick={()=>setDialog(undefined)}>{actions.cancel}</button>
          <button type="submit" className="button button-primary" disabled={busy||props.navigationDisabled||
            (dialog.kind==='create'?!validFolderName(name.trim()):dialog.kind!=='hide'&&!validWorkspaceTitle(name))}>
            {dialog.kind==='create'?t.choose:dialog.kind==='hide'?t.hide:t.save}</button>
        </DialogActions>
      </form>
    </Dialog>}
    <div className="pipa-sidebar-navtree">
      <PaneTabs label={t.sessions} value={props.tab} onChange={props.onTab} variant="segmented" tabs={[
        {id:'chats',label:t.chats,content:props.tab==='chats'?folderList('chats'):null},
        {id:'runs',label:t.runs,content:props.tab==='runs'?folderList('runs'):null},
      ]}/>
    </div>
    <nav className="sidebar-nav pipa-sidebar-foot" aria-label={labels.sections}>
      {(['runs','requests','agents','workflows','settings'] as const).map(screen=><button type="button" key={screen} className="pipa-quiet-action"
        aria-description={screen==='requests'&&count?String(count):undefined} aria-current={props.screen===screen?'page':undefined} onClick={()=>props.onSelectScreen(screen)}>
        <Icon name={icons[screen]} size={15}/>{labels.screens[screen]}{screen==='requests'&&badge}
      </button>)}
    </nav>
    {confirm&&<Dialog opened busy={busy} icon="trash" title={actions.remove} onClose={()=>{if(!busy)setConfirm(undefined)}} closeOnClickOutside={false}>
      <div className="pipa-shelf-dialog">
        <strong><bdi>{confirm.title}</bdi></strong><p>{actions.explain}</p>
        {error&&<p className="error-text" role="alert">{error}</p>}
        <DialogActions><button type="button" className="button" data-autofocus disabled={busy} onClick={()=>setConfirm(undefined)}>{actions.cancel}</button>
        <button type="button" className="button button-primary" disabled={busy} onClick={()=>{void removeChat(confirm.id,confirm.title,confirm.token)}}>{actions.confirm}</button></DialogActions>
      </div>
    </Dialog>}
  </aside>
}
