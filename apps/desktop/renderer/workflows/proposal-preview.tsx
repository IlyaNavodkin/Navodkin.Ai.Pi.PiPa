import { useMemo, useState } from 'react'
import { Button, Textarea, TextInput } from '@mantine/core'
import type { WorkflowPlan, WorkflowProposal } from '../../../../packages/contracts/workflow-proposal'
import { useInterfaceLocale } from '../locale-provider'
import { FieldSelect } from '../ui/field-select'
import { Icon } from '../ui/lucide'
import { WorkflowCanvas, type GraphSelection } from './workflow-canvas'
import { arrange } from './workflow-plan'
import './workflows.css'

const ignore=()=>{}
const issues=new Map<string,string>()
export function ProposalPreview({item,edit,close,apply}:{item:WorkflowProposal;edit:boolean;close:()=>void;apply:(plan:WorkflowPlan)=>Promise<void>}){
  const {locale}=useInterfaceLocale()
  const ru=locale==='ru'
  const [selection,select]=useState<GraphSelection>({kind:'node',id:'step1'})
  const [plan,setPlan]=useState(item.plan)
  const [error,setError]=useState('')
  const [pending,setPending]=useState(false)
  const graph=useMemo(()=>arrange({...item.graph,nodes:item.graph.nodes.map((node,i)=>{
    const step=plan.steps[i-1]
    if(!step)return {...node,label:node.kind==='start'?(ru?'Начало':'Start'):(ru?'Финиш':'Finish')}
    return {...node,label:step.name,detail:step.task,...(node.reviewRetry?{reviewRetry:{...node.reviewRetry,maxAttempts:step.maxAttempts!}}:{})}
  })}),[plan,item,ru])
  const revisions=useMemo(()=>item.roles.flatMap((r,i)=>r.number?[{name:r.name,number:r.number,id:item.graph.nodes[i+1].agentRevisionId!}]:[]),[item])
  const index=graph.nodes.findIndex(n=>n.id===selection?.id)-1
  const step=plan.steps[index],role=item.roles[index]
  const update=(patch:Partial<typeof step>)=>setPlan({...plan,steps:plan.steps.map((s,i)=>i===index?{...s,...patch}:s)})
  async function submit(){
    setPending(true)
    try{await apply(plan)}catch(e){setError(String(e));setPending(false)}
  }
  return <section className="pp-proposal-preview">
    <header>
      {edit?<TextInput label={ru?'Название схемы':'Workflow name'} value={plan.name} maxLength={80}
        onChange={e=>setPlan({...plan,name:e.currentTarget.value})}/>:<strong>{plan.name}</strong>}
      <button type="button" className="dock-icon" onClick={close} aria-label={ru?'Закрыть схему':'Close workflow'}><Icon name="close" size={16}/></button>
    </header>
    <div className="wf-canvas">
      <WorkflowCanvas graph={graph} revisions={revisions} issues={issues} readOnly selection={selection} onSelect={select}
        onReady={ignore} onPositions={ignore} onConnect={ignore} onRetargetReview={ignore}/>
    </div>
    <div className="pp-proposal-form">
      <FieldSelect label={ru?'Шаг':'Step'} value={step?String(index):''}
        data={plan.steps.map((s,i)=>({label:(i+1)+'. '+s.name,value:String(i)}))}
        onChange={v=>select({kind:'node',id:'step'+(Number(v)+1)})}/>
      {step&&<>
        <small>{role.name} · {role.number?'v'+role.number:(ru?'Новая роль':'New role')} · {role.tools.join(', ')||(ru?'Без инструментов':'No tools')}</small>
        <small>{ru?'Входные данные':'Run input'}{index>0?' + '+plan.steps[step.reviewOf?plan.steps.findIndex(s=>s.reviewOf)-1:index-1].name:''}</small>
        {edit?<><TextInput label={ru?'Название шага':'Step name'} value={step.name} maxLength={70} onChange={e=>update({name:e.currentTarget.value})}/>
          <Textarea label={ru?'Задача':'Task'} value={step.task} rows={3} maxLength={3000} onChange={e=>update({task:e.currentTarget.value})}/>
          {step.instructions!==undefined&&<Textarea label={ru?'Инструкции агента':'Agent instructions'} rows={3} maxLength={3000}
            value={step.instructions} onChange={e=>update({instructions:e.currentTarget.value})}/>}</>:<div>{step.task}</div>}
        {step.reviewOf&&<strong>FAIL → {plan.steps[step.reviewOf-1].name} · {ru?'Общий лимит':'Shared limit'} {step.maxAttempts}</strong>}
        {edit&&step.reviewOf&&<FieldSelect label={ru?'Всего попыток':'Total attempts'} value={String(step.maxAttempts)}
          data={Array.from({length:7},(_,i)=>({label:String(i+2),value:String(i+2)}))}
          onChange={v=>setPlan({...plan,steps:plan.steps.map(s=>s.reviewOf?{...s,maxAttempts:Number(v)}:s)})}/>}
      </>}
      {error&&<div role="alert" className="error-text">{error}</div>}
      {edit&&<Button className="button button-primary" loading={pending} onClick={submit}>{ru?'Применить изменения':'Apply changes'}</Button>}
    </div>
  </section>
}
