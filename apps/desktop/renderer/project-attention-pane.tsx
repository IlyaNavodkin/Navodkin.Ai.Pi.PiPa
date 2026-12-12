import { useEffect, useState, type ReactNode } from 'react'
import type { Conversation, DesktopValue, Project, Turn } from '../../../packages/contracts'
import type { HumanQuestion } from '../../../packages/contracts/human-questions'
import type { WorkflowRunSummary } from '../../../packages/contracts/workflow-run'
import { useInterfaceLocale } from './locale-provider'
import { PaneTabs } from './ui/pane-tabs'
import { AttentionDot, StatusBadge } from './ui/status-badge'
import { chatAttention, chatExecution, projectRuns, runAttention, runExecution, type ReadMarks } from './ui/workbench-state'

export type AttentionTab = 'chat' | 'workflow'
const copy = {
  ru:{title:'Сеансы проекта',chat:'Чат',workflow:'Воркфлоу',chats:'Чаты проекта',runs:'Запуски этого проекта',none:'Запусков пока нет.',
    loading:'Загрузка запусков…',failed:'Не удалось получить запуски.',refresh:'Обновить',noChats:'Чатов пока нет.',show:(n:number)=>`Показать все (${n})`,hide:'Показать меньше',
    unread:'Непрочитано',active:'В работе',waiting:'Ждёт пользователя',stopped:'Остановлен',done:'Готово',error:'Ошибка',quiet:'Не начат',pendingError:'Не удалось сверить вопросы Pi.'},
  en:{title:'Project sessions',chat:'Chat',workflow:'Workflow',chats:'Project chats',runs:'Runs in this project',none:'No runs yet.',
    loading:'Loading runs…',failed:'Could not load runs.',refresh:'Refresh',noChats:'No chats yet.',show:(n:number)=>`Show all (${n})`,hide:'Show fewer',
    unread:'Unread',active:'Running',waiting:'Waiting for you',stopped:'Stopped',done:'Done',error:'Failed',quiet:'Idle',pendingError:'Could not check Pi questions.'},
} as const

interface Poll { projectId: string; runs?: WorkflowRunSummary[]; questions?: HumanQuestion[]; runError?: true; questionError?: true }
function runsOf(value: DesktopValue, projectId: string): WorkflowRunSummary[] {
  if (!('runs' in value) || !Array.isArray(value.runs)) throw Error('Run list unavailable.')
  return value.runs.filter(run=>run.projectId===projectId)
}
function questionsOf(value: DesktopValue): HumanQuestion[] {
  if (!('kind' in value) || value.kind!=='human_questions' || !Array.isArray(value.questions)) throw Error('Question list unavailable.')
  return value.questions
}

export function useProjectAttention(projectId: string | undefined, connected: boolean) {
  const [poll,setPoll]=useState<Poll>()
  const [refresh,refetch]=useState(0)
  useEffect(()=>{
    if (!projectId || !connected) return
    let live=true
    let timer: ReturnType<typeof setTimeout> | undefined
    async function tick() {
      if (!live || !projectId) return
      if (!document.hidden) {
        const [runs,questions]=await Promise.allSettled([
          window.piPa.request({type:'workflow.run.list',projectId}).then(value=>runsOf(value,projectId)),
          window.piPa.request({type:'human.questions.list'}).then(questionsOf),
        ])
        if (!live) return
        setPoll(previous=>({projectId,
          ...(runs.status==='fulfilled'?{runs:runs.value}:{runs:previous?.projectId===projectId?previous.runs:undefined,runError:true as const}),
          ...(questions.status==='fulfilled'?{questions:questions.value}:{questions:previous?.projectId===projectId?previous.questions:undefined,questionError:true as const})}))
      }
      if (live) timer=setTimeout(()=>{ void tick() },2200)
    }
    void tick()
    return ()=>{live=false;clearTimeout(timer)}
  },[projectId,connected,refresh])
  return { data:connected&&poll?.projectId===projectId?poll:undefined, refresh:()=>refetch(v=>v+1) }
}

export function ProjectAttentionPane({ project, tab, onTab, conversations, turns, selectedChatId, selectedRunId, reads, data, refresh, connected,
  context, onChat, onRun }: {
  project: Project; tab: AttentionTab; onTab(tab: AttentionTab): void
  conversations: readonly Conversation[]; turns: ReadonlyMap<string,readonly Turn[]>; selectedChatId?: string; selectedRunId?: string
  reads: ReadMarks; data?: Poll; refresh(): void; connected: boolean; context: ReactNode
  onChat(id:string): void; onRun(run: WorkflowRunSummary): void
}) {
  const {locale}=useInterfaceLocale()
  const labels=copy[locale]
  const [expanded,setExpanded]=useState(false)
  const pending=new Set(data?.questions?.filter(q=>q.status==='pending').map(q=>q.conversationId))
  const visible=conversations.filter(c=>c.projectId===project.id&&!c.managedSubagentId&&!c.managedWorkflowRunId)
  const sortedChats=[...visible].sort((a,b)=>a.id===selectedChatId?-1:b.id===selectedChatId?1:0)
  const runs=projectRuns(data?.runs??[],project.id)
  const runRows=<section className="pipa-workflow-list" aria-label={labels.runs}>
    <div className="pipa-attention-header"><strong>{labels.runs}</strong><button type="button" className="pipa-text-button" onClick={refresh} disabled={!connected}>{labels.refresh}</button></div>
    {data?.runError?<p role="alert" className="pipa-side-note">{labels.failed}</p>:!data?.runs&&connected?<p role="status" className="pipa-side-note">{labels.loading}</p>:null}
    {!data?.runError && data?.runs?.length===0 && <p className="pipa-side-note">{labels.none}</p>}
    <ul className="pipa-attention-list">{runs.map(run=>{
      const status=runExecution(run.status),unread=reads['run:'+run.id]!==runAttention(run)
      return <li key={run.id}><button type="button" className="pipa-attention-row" aria-current={run.id===selectedRunId?'true':undefined}
        onClick={()=>onRun(run)} disabled={!connected}><span className="pipa-attention-title"><bdi>{run.workflowName}</bdi>{unread&&<AttentionDot label={labels.unread}/>}</span>
        <span className="pipa-attention-meta"><StatusBadge label={labels[status]} tone={status}/><small>v{run.revisionNumber} · #{run.id.slice(0,8)}</small></span>
      </button></li>
    })}</ul>
  </section>
  const chatRows=<div className="pipa-attention-chat">
    <section aria-label={labels.chats} className="pipa-project-recent">
      <div className="pipa-attention-header"><strong>{labels.chats}</strong>{visible.length>4&&<button type="button" className="pipa-text-button" onClick={()=>setExpanded(!expanded)}>{expanded?labels.hide:labels.show(visible.length)}</button>}</div>
      {data?.questionError&&<p className="pipa-side-note" role="status">{labels.pendingError}</p>}
      {!visible.length&&<p className="pipa-side-note">{labels.noChats}</p>}
      <ul className="pipa-attention-list">{(expanded?sortedChats:sortedChats.slice(0,4)).map(chat=>{
        const items=turns.get(chat.id)??[], status=chatExecution(chat,items,pending.has(chat.id)),stamp=chatAttention(items)
        return <li key={chat.id}><button type="button" className="pipa-attention-row" aria-current={chat.id===selectedChatId?'true':undefined}
          disabled={!connected} onClick={()=>onChat(chat.id)}><span className="pipa-attention-title"><bdi>{chat.title}</bdi>{stamp&&reads['chat:'+chat.id]!==stamp&&<AttentionDot label={labels.unread}/>}</span>
          <StatusBadge label={labels[status]} tone={status}/>
        </button></li>
      })}</ul>
    </section>
    <div className="pipa-attention-context">{tab==='chat'?context:null}</div>
  </div>
  return <PaneTabs label={labels.title} value={tab} onChange={onTab} tabs={[
    {id:'chat',label:labels.chat,content:chatRows},{id:'workflow',label:labels.workflow,content:runRows},
  ]}/>
}
