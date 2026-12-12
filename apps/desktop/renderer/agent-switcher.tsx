import {Checkbox,TextInput} from '@mantine/core'
import {useEffect,useRef,useState} from 'react'
import type {AgentDefinition} from '../../../packages/contracts'
import {useInterfaceLocale} from './locale-provider'
import {Icon} from './ui/lucide'

type Props={
  agents:readonly AgentDefinition[]
  revisionId?:string|null
  label?:string
  pending:boolean
  disabled:boolean
  hasQueue:boolean
  loading?:boolean
  error?:string
  onCatalog?:()=>void
  onChoose:(id:string|null)=>void
}

export function AgentSwitcher({agents,revisionId,label,pending,disabled,hasQueue,loading,error,onCatalog,onChoose}:Props){
  const ru=useInterfaceLocale().locale==='ru'
  const root=useRef<HTMLDetailsElement>(null)
  const [open,setOpen]=useState(false)
  const [query,setQuery]=useState('')
  const [all,setAll]=useState(false)
  const search=useRef<HTMLInputElement>(null)
  const title=revisionId?(label??(ru?'Агент':'Agent')):(ru?'Чат':'Chat')
  const hint=ru?'Выбрать агента или обычный чат':'Choose an agent or a regular chat'
  function close(){
    if(root.current)root.current.open=false
  }
  useEffect(()=>{
    if(!open)return
    search.current?.focus({preventScroll:true})
    function outside(e:Event){if(!root.current?.contains(e.target as Node))close()}
    document.addEventListener('pointerdown',outside)
    document.addEventListener('focusin',outside)
    return ()=>{
      document.removeEventListener('pointerdown',outside)
      document.removeEventListener('focusin',outside)
    }
  },[open])
  function choose(id:string|null){
    if(disabled)return
    close()
    root.current?.querySelector('summary')?.focus()
    if((revisionId??null)!==id)onChoose(id)
  }
  const needle=query.trim().toLocaleLowerCase()
  const published=agents.some(a=>a.revisions.length)
  const options=open?agents.flatMap(agent=>{
    const latest=agent.revisions.at(-1)
    return [...agent.revisions].reverse().filter(r=>
      needle?[r.name,r.settings.description,'v'+r.number].some(s=>s.toLocaleLowerCase().includes(needle)):
        all||r===latest||r.id===revisionId)
  }):[]
  return <details ref={root} name="pipa-compose-tools" className="pipa-toolbar-item pp-agent-switch"
    onToggle={e=>{
      setOpen(e.currentTarget.open)
      if(!e.currentTarget.open){setQuery('');setAll(false)}
    }}>
    <summary title={hint}><Icon name={revisionId?'agent':'chat'} size={15}/>
      <span>{pending?(ru?'Назначается…':'Changing…'):title}</span><Icon name="chevron-down" size={13}/>
    </summary>
    {open&&<div className="pipa-toolbar-popup pp-agent-menu" role="group" aria-label={ru?'Тип чата и агент':'Chat type and agent'}>
      {published&&<TextInput type="search" ref={search} size="xs" value={query} onChange={e=>setQuery(e.currentTarget.value)}
        placeholder={ru?'Поиск по имени, описанию или версии':'Search by name, description or version'}
        aria-label={ru?'Поиск агентов':'Search agents'} leftSection={<Icon name="search" size={14}/>}
        onKeyDown={e=>{
          if(e.key==='Enter'){
            e.preventDefault()
            if(!e.nativeEvent.isComposing&&needle&&options.length===1)choose(options[0].id)
          }
          if(e.key==='ArrowDown'){e.preventDefault();root.current?.querySelector<HTMLButtonElement>('[data-revision]:enabled')?.focus()}
        }}/>}
      {hasQueue&&<p role="status">{ru?'Смена доступна после завершения ответа и очереди.':'Switch after the reply and queue finish.'}</p>}
      <div className="pp-agent-list">
        <button type="button" disabled={disabled} aria-pressed={!revisionId} onClick={()=>choose(null)}>
          <Icon name="chat" size={16}/><span>{ru?'Обычный чат · Pi':'Regular chat · Pi'}</span>
          {!revisionId&&<Icon name="check" size={15}/>}
        </button>
        {options.map(r=><button type="button" key={r.id} data-revision={r.id} disabled={disabled} aria-pressed={r.id===revisionId}
          onClick={()=>choose(r.id)} title={r.settings.description||r.name}>
          <Icon name="agent" size={16}/>
          <span><strong>{r.name} · v{r.number}</strong>{r.settings.description&&<small>{r.settings.description}</small>}</span>
          {r.id===revisionId&&<Icon name="check" size={15}/>}
        </button>)}
        {error?<p role="alert">{error}</p>:loading?<p role="status">{ru?'Загрузка…':'Loading…'}</p>:
          !options.length&&<p>{needle?(ru?'Нет совпадений':'No matches'):
            (ru?'Опубликуйте агента, чтобы выбрать его в чате.':'Publish an agent to use it here.')}</p>}
      </div>
      {agents.some(a=>a.revisions.length>1)&&!needle&&<Checkbox size="xs" label={ru?'Все версии':'All versions'}
        checked={all} onChange={e=>setAll(e.currentTarget.checked)}/>}
      {onCatalog&&<button type="button" className="pp-agent-catalog-link" onClick={()=>{close();onCatalog()}}>
        {ru?'Открыть каталог агентов':'Open agent catalog'}<Icon name="chevron-right" size={14}/></button>}
    </div>}
  </details>
}
