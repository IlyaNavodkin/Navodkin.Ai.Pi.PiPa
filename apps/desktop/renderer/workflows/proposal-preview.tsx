import { useMemo, useState } from 'react'
import { Button, Textarea, TextInput } from '@mantine/core'
import type {AgentRevision} from '../../../../packages/contracts'
import {proposalRestriction, workflowPiTools} from '../../../../packages/contracts/workflow-tools'
import {insertAgentAfter, proposalGraph, type WorkflowPlan, type WorkflowProposal } from '../../../../packages/contracts/workflow-proposal'
import { useInterfaceLocale } from '../locale-provider'
import { FieldSelect } from '../ui/field-select'
import { Icon } from '../ui/lucide'
import { WorkflowCanvas, type GraphSelection } from './workflow-canvas'
import { arrange } from './workflow-plan'
import './workflows.css'

const ignore=()=>{}
const issues=new Map<string,string>()
export function ProposalPreview({item,initialEdit,close,apply,agents,compose}:{item:WorkflowProposal;initialEdit:boolean;close:()=>void
  apply:(plan:WorkflowPlan)=>Promise<void>;agents:AgentRevision[];compose:(text:string)=>void}){
  const [edit,setEdit]=useState(initialEdit)
  const [choice,choose]=useState('')
  const {locale}=useInterfaceLocale()
  const ru=locale==='ru'
  const [selection,select]=useState<GraphSelection>({kind:'node',id:'step1'})
  const [plan,setPlan]=useState(item.plan)
  const [error,setError]=useState('')
  const [pending,setPending]=useState(false)
  const graph=useMemo(()=>{
    const source=item.saved?item.graph:proposalGraph(plan)
    return arrange({...source,nodes:source.nodes.map(n=>n.kind==='agent'?n:
      {...n,label:n.kind==='start'?(ru?'Начало':'Start'):(ru?'Финиш':'Finish')})})
  },[plan,item,ru])
  const index=graph.nodes.findIndex(n=>n.id===selection?.id)-1
  const step=plan.steps[index]
  const current=agents.find(a=>a.id===step?.revisionId)
  const role=current?{name:current.name,number:current.number,tools:workflowPiTools(current.settings)}:
    (item.saved?item.roles[index]:{name:step?.name,number:undefined,tools:step?.tools??[]})
  const options=useMemo(()=>agents.map(a=>{
    const reason=proposalRestriction(a.settings,navigator.platform.startsWith('Win'))
    return {value:a.id,label:a.name+' · v'+a.number+(reason?' · '+reason:''),disabled:!!reason}
  }),[agents])
  const candidate=agents.find(a=>a.id===choice)
  function assign(insert:boolean){
    if(!candidate)return
    if(insert){
      setPlan(insertAgentAfter(plan,index,{revisionId:candidate.id,name:candidate.name.slice(0,70),task:candidate.settings.description}))
      select({kind:'node',id:'step'+(index+2)})
    }else{
      const {instructions,tools,...rest}=step
      setPlan({...plan,steps:plan.steps.map((s,i)=>i===index?{...rest,revisionId:candidate.id}:s)})
    }
    choose('')
    setError('')
  }
  async function ask(){
    if(plan!==item.plan && !(await submit()))return
    const target='«'+plan.name+'», '+(index+1)+'. '+step.name+' — '+step.task
    compose(ru?'Подбери готового агента из каталога для шага схемы '+target+'. Если выбор однозначен, назначь его в предпросмотре. Иначе уточни у меня, кого выбрать.':
      'Find a catalog agent for this workflow step '+target+'. If the match is clear, assign it in preview. Otherwise ask me which agent to use.')
    close()
  }
  const update=(patch:Partial<typeof step>)=>setPlan({...plan,steps:plan.steps.map((s,i)=>i===index?{...s,...patch}:s)})
  async function submit(){
    if(!plan.steps.every(s=>s.task.trim())){
      setError(ru?'Заполните задачу для каждого шага.':'Enter a task for each step.')
      return false
    }
    setPending(true)
    try{await apply(plan);return true}catch(e){setError(String(e));setPending(false);return false}
  }
  return <section className="pp-proposal-preview">
    <header>
      {edit?<TextInput label={ru?'Название схемы':'Workflow name'} value={plan.name} maxLength={80}
        onChange={e=>setPlan({...plan,name:e.currentTarget.value})}/>:<strong>{plan.name}</strong>}
      <button type="button" className="dock-icon" onClick={close} aria-label={ru?'Закрыть схему':'Close workflow'}><Icon name="close" size={16}/></button>
    </header>
    <div className="wf-canvas">
      <WorkflowCanvas graph={graph} revisions={agents} issues={issues} readOnly selection={selection} onSelect={next=>{choose('');select(next)}}
        onReady={ignore} onPositions={ignore} onConnect={ignore} onRetargetReview={ignore}/>
    </div>
    <div className="pp-proposal-form">
      <FieldSelect label={ru?'Шаг':'Step'} value={step?String(index):''}
        data={plan.steps.map((s,i)=>({label:(i+1)+'. '+s.name,value:String(i)}))}
        onChange={v=>{choose('');select({kind:'node',id:'step'+(Number(v)+1)})}}/>
      {step&&<>
        <small>{role.name} · {role.number?'v'+role.number:(ru?'Новая роль':'New role')} · {role.tools.join(', ')||(ru?'Без инструментов':'No tools')}</small>
        <small>{ru?'Входные данные':'Run input'}{index>0?' + '+plan.steps[step.reviewOf?plan.steps.findIndex(s=>s.reviewOf)-1:index-1].name:''}</small>
        {!item.saved&&<>
          {!edit&&<div className="pp-proposal-actions">
            <Button className="button" variant="default" size="xs" onClick={()=>setEdit(true)}>{ru?'Выбрать готового агента':'Choose existing agent'}</Button>
            <Button className="button" variant="subtle" size="xs" onClick={ask}>{ru?'Подобрать в чате':'Find in chat'}</Button>
          </div>}
          {edit&&<div className="pp-agent-picker">
            {agents.length?<FieldSelect label={ru?'Готовый агент':'Existing agent'} searchable value={choice}
              placeholder={ru?'Поиск по имени':'Search by name'} data={options} onChange={choose}
              nothingFoundMessage={ru?'Нет совпадений':'No matches'}/>:
              <small>{ru?'В каталоге пока нет опубликованных агентов.':'No published agents yet.'}</small>}
            {candidate&&<div>{candidate.settings.description}<br/><small>{workflowPiTools(candidate.settings).join(', ')||(ru?'Без инструментов':'No tools')}</small></div>}
            <div className="pp-proposal-actions">
              {agents.length>0&&<>
                <Button className="button" variant="default" size="xs" disabled={!candidate||step.revisionId===choice} onClick={()=>assign(false)}>{ru?'Назначить на шаг':'Assign to step'}</Button>
                <Button className="button" variant="default" size="xs" disabled={!candidate||plan.steps.length>=12} onClick={()=>assign(true)}>
                  {step.reviewOf?(ru?'Добавить проверяющего':'Add reviewer'):(ru?'Вставить после':'Insert after')}
                </Button>
              </>}
              <Button className="button" variant="subtle" size="xs" disabled={pending} onClick={ask}>{ru?'Подобрать в чате':'Find in chat'}</Button>
            </div>
            {options.some(o=>o.disabled)&&<small>{ru?'Для недоступных версий используйте редактор схем.':'Use the workflow editor for unavailable versions.'}</small>}
          </div>}
        </>}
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
