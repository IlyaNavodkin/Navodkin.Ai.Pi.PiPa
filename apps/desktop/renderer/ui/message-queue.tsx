import {useState} from 'react'
import type {QueueAction,Turn} from '../../../../packages/contracts'
import {Icon} from './lucide'
import {DisclosureChevron} from './surfaces'
import './message-queue.css'

const dragType='application/x-pipa-queue'
export function isWaiting(turn:Turn) {
  return turn.status==='queued' && !turn.inputMode && !turn.operation
}

export function MessageQueue({items,disabled,recoveryBlocked,remove,ru,removeLabel}:{
  items:Turn[]; disabled:boolean; recoveryBlocked?:boolean; remove:(id:string)=>void; ru:boolean; removeLabel:string
}) {
  const [collapsed,collapse]=useState(false)
  const [editing,edit]=useState<{id:string;text:string}>()
  const [busy,setBusy]=useState(false)
  const [failure,setFailure]=useState(false)
  const paused=!!items[0].queue?.paused
  const locked=busy||disabled
  const t=(r:string,e:string)=>ru?r:e
  const order=t('Переместить · Alt + ↑ / ↓','Move · Alt + ↑ / ↓')
  const send=t('Отправить','Send')
  const title=paused?t('Приостановлено','Paused'):recoveryBlocked?t('Ожидает проверки','Awaiting review'):t('Очередь','Queue')
  const conversationId=items[0].conversationId

  async function act(command:QueueAction) {
    if(locked||recoveryBlocked&&(command.action==='send'||command.action==='resume'))return
    setBusy(true)
    setFailure(false)
    try{
      await window.piPa.request({type:'chat.queue',conversationId,...command})
      if(command.action==='edit'||command.action==='clear') edit(undefined)
      return true
    }catch{setFailure(true)}
    finally{setBusy(false)}
  }
  async function startEdit(turn:Turn) {
    if(paused || await act({action:'pause'})) edit({id:turn.id,text:turn.message})
  }
  const save=()=>{
    if(editing?.text.trim())void act({action:'edit',turnId:editing.id,message:editing.text})
  }
  const hasEditor=items.some(item=>item.id===editing?.id)
  return <section className="pp-queue" aria-label={t('Очередь сообщений','Message queue')} aria-busy={busy}>
    <header>
      <button type="button" aria-expanded={!collapsed} onClick={()=>collapse(!collapsed)}>
        {title} · {items.length}<DisclosureChevron/>
      </button>
      <button type="button" disabled={locked||hasEditor} onClick={()=>void act({action:'clear',ids:items.map(item=>item.id)})}>
        <Icon name="trash" size={14}/>{t('Очистить всё','Clear all')}
      </button>
      <button type="button" className="pp-queue-toggle" disabled={locked||hasEditor||paused&&recoveryBlocked} onClick={()=>void act({action:paused?'resume':'pause'})}>
        <Icon name={paused?'play':'pause'} size={13}/>{paused?t('Продолжить','Resume'):t('Пауза','Pause')}
      </button>
    </header>
    {failure&&<p role="alert">{t('Не удалось изменить очередь. Проверьте её состояние.','Could not update the queue. Check its current state.')}</p>}
    {!collapsed&&<ol>{items.map((item,index)=>{
      const turnId=item.id
      const count=(item.fileAttachments?.length??0)+(item.annotations?.length??0)+Number(!!item.image)
      return <li key={turnId} data-turn-id={turnId} data-status="queued"
        onDragOver={e=>{if(e.dataTransfer.types.includes(dragType)){e.preventDefault();e.dataTransfer.dropEffect='move'}}}
        onDrop={e=>{
          const source=e.dataTransfer.getData(dragType)
          if(!source)return
          e.preventDefault();e.stopPropagation()
          if(source!==turnId)void act({action:'move',turnId:source,targetId:turnId})
        }}>
        {editing?.id===turnId?<div className="pp-queue-edit">
          <textarea autoFocus aria-label={t('Текст в очереди','Queued text')} maxLength={32768} rows={2} value={editing.text}
            disabled={locked} onChange={e=>edit({id:turnId,text:e.target.value})}
            onKeyDown={e=>{
              if(e.key==='Escape'){e.preventDefault();edit(undefined)}
              if(e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing){e.preventDefault();save()}
            }}/>
          <button type="button" aria-label={t('Сохранить','Save')} disabled={locked||!editing.text.trim()} onClick={save}><Icon name="check"/></button>
          <button type="button" aria-label={t('Отмена','Cancel')} disabled={locked} onClick={()=>edit(undefined)}><Icon name="close"/></button>
        </div>:<>
          <button type="button" className="pp-queue-grip" title={order} aria-label={order} disabled={locked||hasEditor}
            draggable={!locked&&!hasEditor} onDragStart={e=>{e.dataTransfer.setData(dragType,turnId);e.dataTransfer.effectAllowed='move'}}
            onKeyDown={e=>{
              if(!e.altKey||!['ArrowUp','ArrowDown'].includes(e.key))return
              e.preventDefault()
              const target=items[index+(e.key==='ArrowDown'?1:-1)]
              if(target)void act({action:'move',turnId,targetId:target.id})
            }}>
            <Icon name="grip" size={14}/>
          </button>
          <span className="pp-queue-text" title={item.message}>{item.message}</span>
          {!!count&&<small><Icon name="paperclip" size={12}/>{count}</small>}
          <button className="pp-queue-extra" type="button" disabled={locked||hasEditor} aria-label={t('Изменить','Edit')} onClick={()=>void startEdit(item)}><Icon name="write" size={14}/></button>
          <button className="pp-queue-extra" type="button" disabled={locked||hasEditor} aria-label={removeLabel} onClick={()=>remove(turnId)}><Icon name="trash" size={14}/></button>
          <button type="button" disabled={locked||hasEditor||item.queue?.next||recoveryBlocked} title={recoveryBlocked?
            t('Очередь ждёт проверки','Queue waiting for review'):t('Отправить следующим после текущего ответа','Send next after the current reply')}
            onClick={()=>void act({action:'send',turnId})}><Icon name="send" size={14}/>{item.queue?.next?t('Следующее','Next'):send}</button>
        </>}
      </li>
    })}</ol>}
  </section>
}
