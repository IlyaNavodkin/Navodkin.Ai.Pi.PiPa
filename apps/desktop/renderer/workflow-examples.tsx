import { Checkbox, Loader } from '@mantine/core'
import { useEffect, useState } from 'react'
import { exampleIds, workflowExample, type ExampleId, type InstalledExample } from '../../../packages/contracts/workflow-examples'
import { useInterfaceLocale } from './locale-provider'
import { Icon } from './ui/lucide'

export function WorkflowExamples({connected,onInstalled,onOpen}:{
  connected:boolean
  onInstalled(example:InstalledExample):void
  onOpen(example:InstalledExample):void
}) {
  const {locale}=useInterfaceLocale()
  const ru=locale==='ru'
  const [selected,select]=useState<ExampleId[]>([])
  const [installed,setInstalled]=useState<InstalledExample[]>([])
  const [busy,setBusy]=useState(false)
  const [ready,setReady]=useState(false)
  const [error,setError]=useState(false)
  const [revision,reload]=useState(0)
  useEffect(()=>{
    let active=true
    setReady(false)
    if(!connected)return
    window.piPa.request({type:'workflow.example.list'}).then(result=>{
      if(!active)return
      if(!('examples' in result))throw Error()
      setInstalled(result.examples)
      select(ids=>ids.filter(id=>!result.examples.some(item=>item.id===id)))
      setReady(true)
      setError(false)
    }).catch(()=>{if(active)setError(true)})
    return ()=>{active=false}
  },[connected,revision])

  async function create(){
    if(!ready||busy||!selected.length)return
    setBusy(true)
    try{
      for(const id of selected){
        const result=await window.piPa.request({type:'workflow.example.install',id,locale})
        if(!('examples' in result)||result.examples[0]?.id!==id)throw Error()
        const example=result.examples[0]
        onInstalled(example)
        setInstalled(list=>[...list,example])
        select(list=>list.filter(key=>key!==id))
      }
    }catch{setError(true);setReady(false)}
    finally{setBusy(false)}
  }

  return <main className="simple-screen workspace-settings pp-surface">
    <div className="pp-canvas">
      <header className="pp-heading"><h1>{ru?'Примеры':'Examples'}</h1></header>
      <p>{ru?'Выберите схемы для знакомства с воркфлоу. Для каждой создадим отдельный учебный проект с агентами. Запуск вручную может расходовать токены.':
        'Choose workflows to explore. Each gets its own sample project and agents. Running a workflow manually may use tokens.'}</p>
      {exampleIds.map(id=>{
        const item=installed.find(ex=>ex.id===id)
        const spec=workflowExample(id,locale)
        return <article key={id} className="pp-example">
          <div className="pp-example-heading">
            <h2>{item?spec.name:<label htmlFor={'example-'+id}>{spec.name}</label>}</h2>
            {item?<button type="button" className="pp-button" onClick={()=>onOpen(item)}>
              {ru?'Открыть схему':'Open workflow'}<Icon name="arrow-right" size={15}/>
            </button>:<Checkbox id={'example-'+id} checked={selected.includes(id)} disabled={!ready||busy} aria-label={spec.name}
              onChange={event=>select(event.currentTarget.checked?[...selected,id]:selected.filter(key=>key!==id))}/>}
          </div>
          <p>{spec.description}</p>
          <div className="pp-example-steps">
            {spec.graph([]).nodes.filter(n=>n.kind!=='start'&&n.kind!=='end').map(n=>
              <span key={n.id}><Icon size={14} name={n.kind==='agent'?'agent':n.kind==='approval'?'inbox':'flow'}/>{n.label}</span>)}
          </div>
        </article>
      })}
      {error?<div role="alert">{ru?'Не удалось подтвердить состояние примеров.':'Could not verify sample projects.'}
        <button className="pp-button" onClick={()=>reload(v=>v+1)}>{ru?'Проверить':'Check again'}</button>
      </div>:installed.length<exampleIds.length&&<div>
        <button type="button" className="pp-button" disabled={!selected.length||busy||!ready} onClick={()=>void create()}>
          {busy||!ready?<Loader size={14} color="gray"/>:<Icon name="flow" size={15}/>}
          {ru?'Создать выбранные':'Create selected'}{selected.length?' · '+selected.length:''}
        </button>
      </div>}
    </div>
  </main>
}
