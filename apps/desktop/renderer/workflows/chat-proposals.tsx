import { createContext, lazy, Suspense, useContext, useEffect, useId, useRef, useState } from 'react'
import { CodeBlock } from '../ui/code-block'
import { Button, Checkbox, Textarea } from '@mantine/core'
import type { Project, AgentRevision } from '../../../../packages/contracts'
import type { WorkflowProposal as Proposal, ChatSuggestion, RunProposal, WorkflowPlan, ProposalRequest } from '../../../../packages/contracts/workflow-proposal'
import { MAX_WORKFLOW_INPUT_LENGTH } from '../../../../packages/contracts/workflow-run'
import { useInterfaceLocale } from '../locale-provider'
import { Dialog, DialogActions } from '../ui/dialog'
import { Icon } from '../ui/lucide'
import { WorkflowRights } from './workflow-rights'
import { Disclosure } from '../ui/surfaces'
import './chat-proposals.css'

const Preview = lazy(()=>import('./proposal-preview.js').then(m=>({default:m.ProposalPreview})))
const Start = lazy(()=>import('./workflow-run-screens.js').then(m=>({default:m.StartWorkflow})))
type Action = 'view'|'edit'|'save'|'run'
const Context = createContext<{items:ChatSuggestion[]; launch:(item:RunProposal)=>void; open:(item:Proposal,action:Action)=>void}>({items:[],launch:()=>{},open:()=>{}})
export const ProposalProvider = Context.Provider

async function request(command:ProposalRequest) {
  const result = await window.piPa.request(command)
  if (!('proposals' in result)) throw Error('Workflow proposals unavailable')
  return result.proposals
}

export function useProposals(chat:string|undefined, project:Project|undefined, sequence:{current:number},
  otherRequest:number, refresh:()=>void, editSaved:(id:string)=>void, started:(project:string,run:string)=>void, failure:(message:string)=>void,
  agents:AgentRevision[], compose:(text:string)=>void) {
  const [records,setRecords]=useState<ChatSuggestion[]>([])
  const [panel,setPanel]=useState<{id:string;edit:boolean;sequence:number}>()
  const [launch,setLaunch]=useState<RunProposal>()
  const [dialog,setDialog]=useState<{item:Proposal;run:boolean}>()
  const generation=useRef(0)
  const items=records.filter(p=>p.conversationId===chat && p.projectId===project?.id)
  const selected=panel && panel.sequence>=otherRequest ? items.find((p):p is Proposal=>p.kind!=='agents'&&p.kind!=='run'&&p.id===panel.id) : undefined
  function open(item:Proposal,action:Action) {
    if(action==='edit' && item.saved){editSaved(item.saved.workflowId);return}
    if(action==='view'||action==='edit')setPanel({id:item.id,edit:action==='edit',sequence:++sequence.current})
    else setDialog({item,run:action==='run'})
  }
  useEffect(()=>{
    setPanel(undefined)
    setRecords([])
    setLaunch(undefined)
    setDialog(undefined)
    if(!chat)return
    let disposed=false
    const seen=new Set<string>()
    let known:ChatSuggestion[]=[]
    async function read(auto:boolean){
      const epoch=++generation.current
      try{
        const list=await request({type:'workflow.proposal.list',conversationId:chat!})
        if(disposed||generation.current!==epoch)return
        setRecords(list)
        const latest=list.at(-1)
        if(auto && latest && latest.kind!=='agents' && latest.kind!=='run' && !known.some(p=>p.id===latest.id&&p.version===latest.version))open(latest,'view')
        known=list
      }catch(e){if(!disposed)failure(String(e))}
    }
    const off=window.piPa.onEvent(event=>{
      if(event.type!=='turn'||event.turn.conversationId!==chat)return
      const t=event.turn
      const action=t.activity?.tools.findLast(tool=>['pipa_agents','pipa_workflows','pipa_runs'].includes(tool.name) && tool.status==='succeeded')
      const key=t.id+':'+action?.id+':'+action?.occurredAt
      if(action && !seen.has(key)){seen.add(key);void read(true)}
    })
    void read(false)
    return ()=>{disposed=true;off()}
  },[chat])
  const latestAgents=items.findLast(p=>p.kind==='agents')
  async function published(id:string){
    refresh()
    const list=await request({type:'workflow.proposal.list',conversationId:id})
    setRecords(old=>old.some(p=>p.conversationId===id)?list:old)
  }
  async function change(p:Proposal,action:{type:'workflow.proposal.edit';plan:WorkflowPlan}|{type:'workflow.proposal.save';publish:boolean;grants:string[]}) {
    const [item]=await request({...action,conversationId:p.conversationId,id:p.id,expectedVersion:p.version,requestId:crypto.randomUUID()})
    setRecords(rows=>rows.map(r=>r.id===item.id?item:r))
    if(item.kind==='agents'||item.kind==='run')throw Error('Unexpected agent proposal')
    if(item.saved)refresh()
    return item
  }
  const done=(run:{projectId:string;id:string})=>{setDialog(undefined);setLaunch(undefined);started(run.projectId,run.id)}
  return {
    value:{items,open,launch:setLaunch}, published,
    approval:latestAgents&&!latestAgents.published?{id:latestAgents.id,expectedVersion:latestAgents.version}:undefined,
    sequence:selected?panel?.sequence:undefined,
    panel:selected&&<Suspense fallback={null}><Preview key={selected.id+':'+selected.version+':'+panel?.edit} item={selected}
      agents={agents} compose={compose} initialEdit={!!panel?.edit} close={()=>setPanel(undefined)} apply={async plan=>{
        await change(selected,{type:'workflow.proposal.edit',plan})
        setPanel(current=>current && {...current,edit:false})
      }}/></Suspense>,
    dialog:launch&&project&&launch.projectId===project.id&&launch.conversationId===chat?
      <Suspense fallback={null}><Start project={project} revisions={[]} pinnedRevisionId={launch.revisionId}
        initialInput={launch.input} onClose={()=>setLaunch(undefined)} onStarted={done}/></Suspense>:
      dialog&&project&&dialog.item.conversationId===chat&&dialog.item.projectId===project.id&&
      (dialog.item.saved?.revisionId ? <Suspense fallback={null}><Start project={project} revisions={[]}
        pinnedRevisionId={dialog.item.saved.revisionId} onClose={()=>setDialog(undefined)} onStarted={done}/></Suspense> :
        <Confirm item={dialog.item} project={project} run={dialog.run} close={()=>setDialog(undefined)}
          save={grants=>change(dialog.item,{type:'workflow.proposal.save',publish:dialog.run,grants})} started={done}/>)
  }
}

export function ProposalCard({turnId}:{turnId:string}){
  const {items,open,launch}=useContext(Context)
  const {locale}=useInterfaceLocale()
  const ru=locale==='ru'
  const p=items.find(r=>r.turnId===turnId)
  if(!p)return null
  if(p.kind==='run')return <section className="pp-proposal" aria-label={ru?'Предложенный запуск':'Proposed run'}>
    <div className="pp-proposal-actions"><Icon name="flow" size={16}/><strong>{p.name} · v{p.number}</strong></div>
    {p.input&&<div>{p.input}</div>}
    <div className="pp-proposal-actions"><Button size="xs" className="button button-primary" onClick={()=>launch(p)}>
      {ru?'Проверить и запустить':'Review and run'}
    </Button></div>
  </section>
  if(p.kind==='agents'){
    const latest=items.findLast(a=>a.kind==='agents')
    return <div className="message-body pipa-markdown">
      <CodeBlock language="json" closed text={JSON.stringify({agents:p.agents},null,2)}/>
      {p.published?<p>{ru?'Сохранено в каталоге агентов.':'Saved to the agent catalog.'}</p>:
        p===latest&&<p>{ru?'Обсудите изменения или напишите «Сохрани агентов», чтобы добавить их в каталог с указанными правами.':
          'Ask for changes or type “Save agents” to add them to the catalog with the listed permissions.'}</p>}
    </div>
  }
  const created=p.plan.steps.filter(s=>!s.revisionId).length
  const rights=p.roles.some(r=>r.tools.length)
  return <section className="pp-proposal" aria-label={ru?'Предложенная схема':'Proposed workflow'}>
    <button className="pp-proposal-title" type="button" onClick={()=>open(p,'view')}>
      <Icon name="flow" size={16}/><strong>{p.graph.name}</strong><Icon name="chevron-right" size={15}/>
    </button>
    <div>{p.plan.steps.map(s=>s.name).join(' → ')}</div>
    <small>{p.saved ? (p.saved.revisionId?(ru?'Опубликовано':'Published'):(ru?'Черновик сохранён':'Draft saved')) :
      (ru?'Проверено · Новых ролей ':'Validated · New roles ')+created+(ru?' · Из каталога ':' · Reused ')+(p.roles.length-created)}
      {!p.saved&&rights&&(ru?' · Требуется согласовать права':' · Review permissions')}</small>
    <div className="pp-proposal-actions">
      <Button className="button button-primary" size="xs" onClick={()=>open(p,'run')}>{ru?'Запустить':'Run'}</Button>
      <Button className="button" variant="default" size="xs" onClick={()=>open(p,'edit')}>{ru?'Редактировать':'Edit'}</Button>
      {!p.saved&&<Button className="button" variant="default" size="xs" onClick={()=>open(p,'save')}>{ru?'Сохранить':'Save'}</Button>}
    </div>
  </section>
}

function Confirm({item:p,project,run,close,save,started}:{item:Proposal;project:Project;run:boolean;close:()=>void
  save:(grants:string[])=>Promise<Proposal>;started:(r:{id:string;projectId:string})=>void}){
  const {locale}=useInterfaceLocale()
  const ru=locale==='ru'
  const [input,setInput]=useState('')
  const statusId=useId()
  const [grants,setGrants]=useState<ReadonlySet<string>>(()=>new Set<string>())
  // One agent can appear in several steps with independent approvals.
  const byStep=p.roles.map((role,i)=>role.tools.map(tool=>i+':'+tool))
  const required=byStep.flat()
  const approved=required.filter(key=>grants.has(key))
  const complete=approved.length===required.length
  function select(keys:readonly string[],checked:boolean){
    setGrants(previous=>{
      const next=new Set(previous)
      for(const key of keys){
        if(checked)next.add(key)
        else next.delete(key)
      }
      return next
    })
  }
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const pending=useRef(false)
  const attempt=p.plan.steps.find(s=>s.reviewOf)?.maxAttempts
  async function confirm(){
    if(pending.current||error||!complete)return
    pending.current=true
    setBusy(true)
    try{
      const updated=await save(approved)
      if(!run){close();return}
      const revisionId=updated.saved?.revisionId
      if(!revisionId)throw Error('Missing published revision')
      const result=await window.piPa.request({type:'workflow.run.start',projectId:project.id,revisionId,input,requestId:crypto.randomUUID()})
      if(!('activations' in result))throw Error('Run not confirmed')
      started(result)
    }catch(e){
      setError((ru?'Проверьте «Схемы» и «Запуски» перед повтором. ':'Check Workflows and Runs before retrying. ')+String(e))
    }finally{setBusy(false)}
  }
  return <Dialog opened wide busy={busy} title={p.plan.name} icon={run?'play':'flow'} onClose={close}>
    <div className="pp-proposal-form">
      <strong>{project.title}{attempt && (ru?' · Всего попыток ':' · Total attempts ')+attempt}</strong>
      {!p.saved && p.plan.steps.some(s=>!s.revisionId)&&<small>{ru?'Новые роли будут опубликованы в каталоге агентов.':'New roles will be published in the agent catalog.'}</small>}
      {p.roles.map((role,i)=>{
        const keys=byStep[i]
        const count=keys.filter(key=>grants.has(key)).length
        return <div key={i} className="pp-proposal-role">
          <Disclosure label={role.name+(role.number?' · v'+role.number:(ru?' · Новая роль':' · New role'))}>
            <div>{p.plan.steps[i].instructions}</div><div>{p.plan.steps[i].task}</div>
          </Disclosure>
          {keys.length>0&&<WorkflowRights compact revision={{id:p.graph.nodes[i+1].agentRevisionId!,name:role.name,
            number:role.number??1,settings:{piTools:role.tools}}}/>}
          {keys.length>1&&<Checkbox fw={600} disabled={busy}
            label={(ru?'Все права · Шаг ':'All permissions · Step ')+(i+1)+' · '+role.name}
            checked={count===keys.length} indeterminate={count>0&&count<keys.length}
            onChange={event=>select(keys,event.currentTarget.checked)}/>}
          {role.tools.map((tool,j)=><Checkbox key={tool} disabled={busy}
            label={(ru?'Разрешить ':'Allow ')+tool+' · '+role.name} checked={grants.has(keys[j])}
            onChange={event=>select([keys[j]],event.currentTarget.checked)}/>)}
        </div>
      })}
      {!p.roles.some(r=>r.tools.includes('write'))&&<small>{ru?'Создание файлов недоступно. Результат останется в запуске.':'No file creation. Results stay in the run.'}</small>}
      {run&&<Textarea label={ru?'Входные данные':'Run input'} placeholder={p.plan.inputHint} value={input} spellCheck
        maxLength={MAX_WORKFLOW_INPUT_LENGTH} onChange={event=>setInput(event.currentTarget.value)} rows={3}/>}
      {error&&<div role="alert" className="error-text">{error}</div>}
      <DialogActions>
        {required.length>0&&<div className="pp-proposal-permissions">
          <div id={statusId} role="status" aria-atomic="true">
            <strong>{ru?'Подтверждено прав: ':'Permissions approved: '}{approved.length}/{required.length}</strong>
            {!complete&&<small>{run
              ? (ru?'Для запуска подтвердите все права.':'Approve all permissions to run.')
              : (ru?'Для сохранения подтвердите все права.':'Approve all permissions to save.')}</small>}
          </div>
          <Button variant="default" className="button" disabled={busy} onClick={()=>select(required,!complete)}>
            {complete?(ru?'Снять все':'Clear all'):(ru?'Выбрать все':'Select all')}
          </Button>
        </div>}
        <Button variant="default" className="button" onClick={close} disabled={busy}>{ru?'Отмена':'Cancel'}</Button>
        <Button className="button button-primary" loading={busy} onClick={confirm}
          aria-describedby={required.length?statusId:undefined} disabled={!!error||!complete}>
          {run?(ru?'Опубликовать и запустить':'Publish and run'):(ru?'Сохранить черновик':'Save draft')}
        </Button>
      </DialogActions>
    </div>
  </Dialog>
}
