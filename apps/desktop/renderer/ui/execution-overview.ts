import type {Turn,TurnStatus} from '../../../../packages/contracts'
import type {FeedEntry} from '../../../../packages/contracts/chat-feed'

type Lang='ru'|'en'
type Phase={seq:number;ms?:number;at?:number;next?:string}
type Meter={input:number;output:number;cacheRead:number;cacheWrite:number}
type Observation={anchor?:number;phases:Phase[];tools:number;open:boolean;meter?:Meter}
export type Evidence=Observation&{status:TurnStatus;live:boolean}
const meters=(v:Meter):Meter=>({input:v.input,output:v.output,cacheRead:v.cacheRead,cacheWrite:v.cacheWrite})
const memo=new WeakMap<readonly FeedEntry[],Observation>()

/** The overview only indexes structural facts. Display blocks stay in their timeline positions.
 * A usage row is cumulative for one turn, not an increment. Never SUM feed rows.
 * Old snapshots can have an unmatched start; a visible boundary or settled turn closes it. */
function index(feed:readonly FeedEntry[]):Observation{
  const cached=memo.get(feed)
  if(cached)return cached
  const phases:Phase[]=[],seen=new Set<number>(),actions=new Set<string>()
  let active:Phase|undefined,anchor:number|undefined,meter:Meter|undefined
  let next:Phase|undefined
  const sorted=feed.every((e,i)=>!i||e.seq>=feed[i-1].seq)?feed:[...feed].sort((a,b)=>a.seq-b.seq)
  for(const entry of sorted){
    if(seen.has(entry.seq))continue
    seen.add(entry.seq)
    if(entry.kind==='thinking'){
      anchor??=entry.seq
      if(entry.stage==='end'){
        if(active&&entry.durationMs!==undefined)active.ms=entry.durationMs
        active=undefined
      }else if(!active){
        next={seq:entry.seq,at:entry.occurredAt}
        phases.push(next)
        if(entry.stage==='start')active=next
      }
      continue
    }
    if(entry.kind==='usage'){anchor??=entry.seq;meter=meters(entry)}
    const action=entry.kind==='tool'&&entry.tool.status==='running'
    if(action&&entry.kind==='tool')actions.add(entry.tool.id)
    if(entry.kind==='text'||action||entry.kind==='capture'||entry.kind==='child'||entry.kind==='limit'){
      if(next)next.next=entry.kind==='tool'?entry.tool.name:entry.kind==='text'?'$text':
        entry.kind==='capture'?'$capture':entry.kind==='child'?'$child':undefined
      next=undefined
    }
    if(entry.kind!=='prompt'&&(entry.kind!=='state'||entry.status!=='running'))active=undefined
  }
  const result={anchor,phases,tools:actions.size,open:!!active,meter}
  memo.set(feed,result)
  return result
}
export function turnEvidence(turn:Turn):Evidence{
  const base:Observation=turn.feed?index(turn.feed):{phases:[],tools:0,open:false}
  const meter=turn.activity?.usage??base.meter
  return {...base,status:turn.status,live:base.open&&turn.status==='running',
    ...(meter?{meter:meters(meter)}:{})}
}

/** Projection happens before pagination. Otherwise hidden usage fragments consume hundreds
 * of empty virtual rows. Prompts (including queued ones), errors and cancellation stay in place. */
export function visibleEvents(turn:Turn):readonly FeedEntry[]{
  const feed=turn.feed??[]
  const {anchor}=index(feed)
  const hasDisplay = feed.some(e=>e.kind==='thinking' && e.stage==='start' && e.display?.text.trim())
  const overview = hasDisplay ? feed.find(e=>e.kind==='usage')?.seq : anchor
  const answer=!!turn.text||feed.some(e=>e.kind==='capture')
  return feed.filter(e=>{
    if(e.kind==='thinking'&&e.stage==='start'&&e.display?.text.trim())return true
    if(e.kind==='thinking'||e.kind==='usage')return e.seq===overview
    if(e.kind==='state'&&(e.status==='queued'||e.status==='running'&&(anchor!==undefined||answer)||e.status==='succeeded'&&answer))return false
    return true
  })
}

function quantity(n:number,forms:readonly [string,string,string],en:string,ru:boolean){
  if(!ru)return n+' '+en+(n===1?'':'s')
  const k=n%10
  return n+' '+forms[n%100>=11&&n%100<=14?2:k===1?0:k>=2&&k<=4?1:2]
}
function el<K extends keyof HTMLElementTagNameMap>(tag:K,text?:string,cls?:string){
  const node=document.createElement(tag)
  if(text!==undefined)node.textContent=text
  if(cls)node.className=cls
  return node
}
export function overviewCopy(info:Evidence,locale:Lang){
  const ru=locale==='ru'
  const state=info.live?(ru?'Pi размышляет…':'Pi is thinking…'):
    info.status==='cancelling'?(ru?'Остановка…':'Stopping…'):
    info.status==='cancelled'?(ru?'Остановлено':'Stopped'):
    info.status==='interrupted'?(ru?'Прервано':'Interrupted'):
    info.status==='failed'?(ru?'Ошибка':'Failed'):
    info.status==='running'?(ru?'В работе':'In progress'):(ru?'Ход работы':'Activity')
  const infoLine=[
    info.phases.length?quantity(info.phases.length,['этап','этапа','этапов'],'phase',ru):'',
    info.tools?quantity(info.tools,['действие','действия','действий'],'action',ru):'',
  ].filter(Boolean).join(' · ')
  return {state,infoLine:infoLine||(ru?'Расход за ход':'Turn usage')}
}
/** Stable native disclosure: streaming updates preserve keyboard focus and the user's open state.
 * This module is used by the React renderer and by the isolated visual entry, not a second view. */
export function mountExecutionOverview(host:HTMLElement,initial:Evidence,locale:Lang){
  const details=el('details',undefined,'pp-progress')
  const summary=el('summary'),dot=el('span',undefined,'pp-progress-dot')
  const label=el('strong'),meta=el('span'),chevron=el('span','›','pp-progress-chevron')
  dot.setAttribute('aria-hidden','true');chevron.setAttribute('aria-hidden','true')
  summary.append(dot,label,meta,chevron)
  const body=el('div',undefined,'pp-progress-body')
  details.append(summary,body)
  host.replaceChildren(details)
  let info=initial,lang=locale,dirty=true
  function renderBody(){
    if(!details.open||!dirty)return
    dirty=false
    const ru=lang==='ru'
    body.replaceChildren()
    const rows=el('ol')
    for(const phase of info.phases){
      const row=el('li')
      const when=phase.at?new Date(phase.at).toLocaleTimeString(lang,{hour:'2-digit',minute:'2-digit',second:'2-digit'}):'#'+phase.seq
      const step=phase.next==='$text'?(ru?'Текст ответа':'Response text'):phase.next==='$capture'?(ru?'Снимок страницы':'Snapshot'):
        phase.next==='$child'?(ru?'Субагент':'Subagent'):phase.next
      const duration=phase.ms===undefined?'':phase.ms<1000?phase.ms+(ru?' мс':' ms'):
        (phase.ms/1000).toLocaleString(lang,{maximumFractionDigits:1})+(ru?' с':' s')
      row.append(el('time',when),el('span',step?(ru?'Далее: ':'Next: ')+step:
        phase===info.phases.at(-1)&&info.live?(ru?'Обработка…':'Processing…'):(ru?'Этап обработки':'Processing phase')),el('small',duration))
      rows.append(row)
    }
    if(rows.childElementCount)body.append(rows)
    if(info.meter){
      const dl=el('dl'),m=info.meter
      for(const [name,value] of [[ru?'Ввод':'Input',m.input],[ru?'Вывод':'Output',m.output],
        [ru?'Кэш: чтение':'Cache read',m.cacheRead],[ru?'Кэш: запись':'Cache write',m.cacheWrite]] as const){
        const pair=el('div')
        pair.append(el('dt',name),el('dd',value.toLocaleString(lang)))
        dl.append(pair)
      }
      body.append(el('strong',ru?'Токены за ход':'Tokens this turn'),dl)
    }else if(!rows.childElementCount)body.append(el('p',ru?'Нет данных о расходе.':'No usage reported.'))
  }
  function update(value:Evidence,l:Lang){
    info=value;lang=l;dirty=true
    const copy=overviewCopy(info,l)
    label.textContent=copy.state;meta.textContent=copy.infoLine
    details.dataset.live=String(info.live)
    details.dataset.status=info.status
    renderBody()
  }
  details.addEventListener('toggle',renderBody)
  update(initial,locale)
  return {update,destroy(){details.removeEventListener('toggle',renderBody);details.remove()}}
}
