import { countryFlag } from './flags.js'
import { Menu } from '@mantine/core'
import { useEffect, useRef, useState } from 'react'
import type { AgentDefinition, Conversation } from '../../../../packages/contracts'
import type { WorkflowRunSummary } from '../../../../packages/contracts/workflow-run'
import type { HumanQuestion } from '../../../../packages/contracts/human-questions'
import { useInterfaceLocale } from '../locale-provider'
import { Icon } from './lucide'
import { Mascot } from './mascot'
import { StatusBadge, type StatusTone } from './status-badge'
import { runExecution } from './workbench-state'

type Summary = { tone: StatusTone; label: string }
type Props = {
  current?: Conversation
  chats: readonly Conversation[]
  allChats: readonly Conversation[]
  states: ReadonlyMap<string, Summary>
  agents: readonly AgentDefinition[]
  runs: readonly WorkflowRunSummary[]
  questions: readonly HumanQuestion[]
  onSelect: (projectId:string, id:string) => void
  onRun: (projectId:string, id:string) => void
  onRequests: () => void
  onAgent: (id:string) => void
  disabled: boolean
}

function useRotation(count:number, paused:boolean, key:string) {
  const [index,setIndex] = useState(0)
  useEffect(()=>setIndex(0),[key])
  useEffect(()=>{
    if (paused || count<2) return
    const timer = window.setInterval(()=>setIndex(i=>(i+1)%count),6000)
    return ()=>window.clearInterval(timer)
  },[count,paused,key])
  return index % Math.max(count,1)
}

function Pocket({agents,paused}:{agents:readonly AgentDefinition[];paused:boolean}) {
  const rail=useRef<HTMLSpanElement>(null)
  const [size,setSize]=useState(1)
  useEffect(()=>{
    const observer=new ResizeObserver(([entry])=>setSize(Math.max(1,Math.floor(entry.contentRect.width/52))))
    observer.observe(rail.current!)
    return ()=>observer.disconnect()
  },[])
  const page=useRotation(Math.ceil(agents.length/size),paused,agents.map(a=>a.id).join('|'))
  return <span className="pp-pocket" ref={rail} aria-hidden="true">
    {agents.slice(page*size,(page+1)*size).map(({id,draft},i)=>
      <span className="pp-pal" key={id} style={{animationDelay:-i*.61+'s'}}>
        <Mascot name={draft.name} avatar={draft.avatar} tone={draft.avatarTone} appearance={draft.appearance} active={!paused}/>
        {i===0&&countryFlag?<i className="pp-flag"><img src={countryFlag} alt=""/></i>:<i>{['●','✦','♥'][i%3]}</i>}
      </span>)}
  </span>
}

export function SessionTitle({current,chats,allChats,states,agents,runs,questions,onSelect,onRun,onRequests,onAgent,disabled}:Props) {
  const ru=useInterfaceLocale().locale==='ru'
  const [open,setOpen]=useState(false)
  const [hover,setHover]=useState(false)
  const [focused,setFocused]=useState(false)
  const [still,setStill]=useState(()=>document.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches)
  useEffect(()=>{
    const motion=matchMedia('(prefers-reduced-motion: reduce)')
    const sync=()=>setStill(document.hidden||motion.matches)
    motion.addEventListener('change',sync)
    document.addEventListener('visibilitychange',sync)
    return ()=>{ motion.removeEventListener('change',sync);document.removeEventListener('visibilitychange',sync) }
  },[])
  const paused=open||hover||focused||still
  const label=ru?'Чаты проекта':'Project chats'
  const pending=questions.filter(q=>q.status==='pending')
  const working=allChats.filter(c=>!c.managedWorkflowRunId && states.get(c.id)?.tone==='active')
  const queue=[
    ...working.map(c=>({id:'chat:'+c.id,kind:ru?'Чат':'Chat',title:c.title,waiting:false,go:()=>onSelect(c.projectId,c.id)})),
    ...runs.filter(r=>['active','waiting'].includes(runExecution(r.status))).map(r=>({
      id:'run:'+r.id,kind:ru?'Воркфлоу':'Workflow',title:r.workflowName,waiting:r.status==='waiting_approval',go:()=>onRun(r.projectId,r.id)})),
  ]
  const index=useRotation(queue.length,paused||!!pending.length,queue.map(s=>s.id).join('|'))
  const item=queue[index]
  const question=pending[0]
  const notice=question ? (ru?'Вопрос':'Question')+(pending.length>1?' ×'+pending.length:'') : undefined
  const heading=notice ? notice+' · '+question.question : item ? item.kind+' · '+item.title : undefined
  const fallback=current?label+' · '+current.title:(ru?'Сессии':'Sessions')
  const idle=ru?'Нет активных сессий':'No active sessions'
  return <Menu withinPortal position="bottom" width="min(360px, 90vw)" returnFocus opened={open} onChange={setOpen}>
    <Menu.Target>
      <button className="pp-session-title" type="button" disabled={disabled} data-paused={paused}
        aria-label={heading??fallback} title={heading??(agents.length?idle+' · '+agents.map(a=>a.name).join(', '):fallback)}
        onMouseEnter={()=>setHover(true)} onMouseLeave={()=>setHover(false)}
        onFocus={()=>setFocused(true)} onBlur={()=>setFocused(false)}>
        {question ? <span className="pp-question" role="status"><Icon name="inbox" size={15}/><strong>{notice}</strong><bdi>{question.question}</bdi></span>
          : item ? <span className="pp-ticker"><span className="pp-ticker-line" key={item.id}>
            <span className="pp-session-dot" data-tone={item.waiting?'waiting':'active'}/>
            <span className="pp-session-kind">{item.kind}</span><bdi>{item.title}</bdi>
          </span></span>
          : agents.length ? <Pocket agents={agents} paused={paused}/> : <bdi>{current?.title??idle}</bdi>}
        <Icon name="chevron-down" size={14}/>
      </button>
    </Menu.Target>
    <Menu.Dropdown className="pipa-menu-surface pp-session-menu">
      {pending.map(q=><Menu.Item key={q.id} onClick={onRequests} leftSection={<Icon name="inbox"/>}>
        <bdi>{ru?'Ответить':'Reply'} · {q.question}</bdi>
      </Menu.Item>)}
      {!!queue.length&&<Menu.Label>{ru?'Активные сессии':'Active sessions'}</Menu.Label>}
      {queue.map(s=><Menu.Item key={s.id} onClick={s.go}>
        <bdi>{s.kind} · {s.title}</bdi>
        <StatusBadge tone={s.waiting?'waiting':'active'} label={s.waiting?(ru?'Ждёт решения':'Waiting'):(ru?'В работе':'Running')}/>
      </Menu.Item>)}
      {!!chats.length&&<Menu.Label>{label}</Menu.Label>}
      {chats.filter(c=>!working.some(w=>w.id===c.id)).map(chat=>{
        const status=states.get(chat.id)
        return <Menu.Item key={chat.id} aria-current={current?.id===chat.id?'page':undefined}
          onClick={()=>onSelect(chat.projectId,chat.id)}
          rightSection={current?.id===chat.id?<Icon name="check"/>:null}>
          <bdi>{chat.title}</bdi>
          {status&&<StatusBadge tone={status.tone} label={status.label}/>}
        </Menu.Item>
      })}
      {!!agents.length&&<Menu.Label>{ru?'Агенты':'Agents'}</Menu.Label>}
      {agents.map(({id,name,draft})=><Menu.Item key={id} onClick={()=>onAgent(id)}
        leftSection={<Mascot name={draft.name} avatar={draft.avatar} tone={draft.avatarTone} appearance={draft.appearance} active={false}/>}>
        {name||(ru?'Новый агент':'New agent')}
      </Menu.Item>)}
      {!agents.length&&!queue.length&&!chats.length&&!pending.length&&<Menu.Label>{idle}</Menu.Label>}
    </Menu.Dropdown>
  </Menu>
}
