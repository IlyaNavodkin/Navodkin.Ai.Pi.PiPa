import { FieldSelect } from './ui/field-select'
import {CopyText} from './ui/copy-text'
import {Disclosure} from './ui/surfaces'
import {captureEnglish} from "../../../packages/contracts/capture-status"
import {useEffect,useMemo,useState,type CSSProperties} from 'react'
import type {Project} from '../../../packages/contracts'
import {errors,isErrorCode,tokenTotal,type ErrorCode,type InsightsRequest,type LogPage,type TokenCounts,type UsageKey,type UsageReport,type UsageRequest} from '../../../packages/contracts/insights'
import {useInterfaceLocale} from './locale-provider'
import {Panel,Refresh,Segment,Surface} from './ui/surfaces'

type View='usage'|'logs'
const columns=['input','output','cacheRead','cacheWrite'] as const
const round=(value:number)=>Math.round(value/1024/1024*100)/100
const names={ru:['Ввод','Вывод','Чтение кэша','Запись в кэш'],en:['Input','Output','Cache read','Cache write']}
const faultEnglish:Record<ErrorCode,string>={
  ...captureEnglish,
  'APP-001':'Request failed. Refresh the workspace.','APP-002':'Interface stopped. Restart the window and verify task state.',
  'APP-003':'Notification delivery failed. Check OS permissions.','PI-101':'Model or turn failed. Check service and model.',
  'PI-102':'Turn outcome unknown. Check for changes before retrying.','PI-103':'Configuration not applied. Check the confirmed settings.',
  'TOOL-201':'Tool did not complete. Review the chat timeline.','BRW-301':'Browser call failed. Check the tab and refresh the snapshot.',
  'BRW-302':'Browser action unconfirmed. Check the page. Do not retry automatically.','BRW-303':'Page did not load. Check address and network.',
  'BRW-304':'Tab stopped unexpectedly. Reopen and verify the result.','BRW-305':'Page reported an error. Console text is not stored.',
  'WF-401':'Workflow action failed. Check the graph and run.','WF-402':'Step outcome unknown. Verify effects in Recovery.',
  'WF-403':'Revision or cursor mismatch. Review already executed actions before restarting.',
  'FS-501':'Project operation failed. Verify the file location.','RV-601':'Rewind unconfirmed. Check files and request a new preview.',
  'AG-701':'Agent operation failed. Check revision and permissions.','LOG-801':'Logs unavailable. Check storage space and permissions.',
}
const codes=Object.keys(errors).filter(isErrorCode)

function Chart({report,interval}:{report:UsageReport;interval:UsageRequest['interval']}){
  const {locale}=useInterfaceLocale(),ru=locale==='ru',fmt=new Intl.NumberFormat(locale)
  const [active,pick]=useState(report.timeline.length-1)
  const index=Math.min(active,report.timeline.length-1),point=report.timeline[index]
  const max=Math.max(1,...report.timeline.map(tokenTotal))
  const text=(p:typeof point)=>[p.date,fmt.format(tokenTotal(p)),...columns.map((k,i)=>names[locale][i]+': '+fmt.format(p[k]))].join(' · ')
  return <>
    <div className="pp-metrics">{columns.map((key,i)=><div key={key}><span>
      <i aria-hidden="true" className="pp-mark" style={{'--swatch':`var(--${key})`} as CSSProperties}/>{names[locale][i]}
    </span><strong>{fmt.format(report.total[key])}</strong></div>)}</div>
    {tokenTotal(report.total)>0?<figure style={{margin:0}}>
      <figcaption className="pp-chart-key"><span>{report.from} — {report.through} · UTC</span><span>{ru?'Пик':'Peak'} {fmt.format(max)}</span></figcaption>
      <div className="pp-chart" role="group" aria-label={ru?'Токены по периодам. Перемещение стрелками.':'Tokens by period. Use arrow keys.'}>
        <div className="pp-bars">{report.timeline.map((p,i)=>
          <button type="button" key={p.date} tabIndex={i===index?0:-1} title={text(p)} aria-label={text(p)} aria-pressed={i===index}
            ref={node=>{if(node&&i===report.timeline.length-1&&index===i&&node.parentElement?.parentElement){
              const scroll=node.parentElement.parentElement;scroll.scrollLeft=scroll.scrollWidth
            }}}
            onMouseEnter={()=>pick(i)} onFocus={()=>pick(i)} onClick={()=>pick(i)} onKeyDown={e=>{
              const to=e.key==='ArrowLeft'?i-1:e.key==='ArrowRight'?i+1:e.key==='Home'?0:e.key==='End'?report.timeline.length-1:-1
              if(to>=0&&to<report.timeline.length){e.preventDefault();(e.currentTarget.parentElement?.children[to] as HTMLButtonElement)?.focus()}
            }}>
            {columns.map(k=><i key={k} style={{height:(p[k]/max*100)+'%',background:`var(--${k})`}}/>)}
          </button>)}</div>
      </div>
      <div className="pp-chart-output"><strong>{interval==='week'?(ru?'Неделя с ':'Week of '):''}{point.date} · {fmt.format(tokenTotal(point))}</strong>
        {columns.map((k,i)=><span key={k}>{names[locale][i]}: {fmt.format(point[k])}</span>)}</div>
    </figure>:<p className="pp-empty">{ru?'За этот период нет показаний Pi SDK.':'No Pi SDK usage was recorded in this period.'}</p>}
    <Disclosure label={<>{ru?'Значения по периодам':'Data by period'}</>}>
      <div className="pp-table-scroll" tabIndex={0}><table className="pp-table">
        <thead><tr><th>UTC</th>{names[locale].map(n=><th key={n}>{n}</th>)}<th>{ru?'Всего':'Total'}</th></tr></thead>
        <tbody>{report.timeline.map(p=><tr key={p.date}><th scope="row">{p.date}</th><Counts value={p} locale={locale}/></tr>)}</tbody>
      </table></div></Disclosure>
  </>
}
function Counts({value,locale}:{value:TokenCounts;locale:string}){
  return <>{columns.map(k=><td key={k}>{value[k].toLocaleString(locale)}</td>)}<td><strong>{tokenTotal(value).toLocaleString(locale)}</strong></td></>
}

export function Insights({screen,projects,connected}:{screen:View;projects:readonly Project[];connected:boolean}){
  const {locale,text}=useInterfaceLocale(),ru=locale==='ru',usage=screen==='usage'
  const [project,setProject]=useState(''),[days,setDays]=useState<UsageRequest['days']>(30)
  const [interval,setInterval]=useState<UsageRequest['interval']>('day'),[group,setGroup]=useState<UsageKey>('model')
  const [code,setCode]=useState<ErrorCode>(),[pages,setPages]=useState<number[]>([])
  const [refresh,update]=useState(0),[offset,setOffset]=useState(0)
  const [state,setState]=useState<{query:InsightsRequest;value?:UsageReport|LogPage;error?:boolean}>()
  const query=useMemo<InsightsRequest>(()=>usage?
    {type:'usage.report',projectId:project||undefined,days,group,interval,offset}:
    {type:'logs.read',projectId:project||undefined,code,before:pages.at(-1)},[usage,project,days,group,interval,offset,code,pages,refresh,connected])
  useEffect(()=>{
    let live=true
    if(connected)void window.piPa.request(query).then(value=>{
      if(!('kind' in value)||value.kind!==(usage?'usage':'logs'))throw Error('unexpected reply')
      if(live)setState({query,value:value as UsageReport|LogPage})
    }).catch(()=>{if(live)setState({query,error:true})})
    return ()=>{live=false}
  },[query,connected,usage])
  const busy=connected&&query!==state?.query,data=connected&&!busy?state?.value:undefined
  const groups:readonly (readonly [UsageKey,string])[]=[['model',ru?'Модели':'Models'],['agent',ru?'Агенты':'Agents'],['workflow',ru?'Схемы':'Workflows'],['run',ru?'Запуски':'Runs']]
  const nil:Record<UsageKey,string>=ru?{agent:'Без агента',workflow:'Вне воркфлоу',run:'Вне запуска',model:'Модель не указана'}:
    {agent:'No agent',workflow:'Outside workflows',run:'Outside runs',model:'Unknown model'}
  const reset=()=>{setOffset(0);setPages([])}
  return <Surface kicker={usage?'Pi SDK · UTC':ru?'Локальный профиль':'Local profile'} title={text.sidebar.screens[screen]} busy={busy}
    action={<Refresh label={ru?'Обновить':'Refresh'} busy={busy||!connected} onClick={()=>{reset();update(i=>i+1)}}/>}>
    <div className="pp-toolbar">
      <div className="pp-filter"><span>{ru?'Проект':'Project'}</span>
        <FieldSelect aria-label={ru?'Проект':'Project'} value={project} onChange={id=>{setProject(id);reset()}}
          data={[{value:'',label:ru?'Все проекты':'All projects'},...projects.map(p=>({value:p.id,label:p.title}))]}/></div>
      {usage?<><div className="pp-filter pp-period"><span>{ru?'Период':'Period'}</span>
        <FieldSelect aria-label={ru?'Период':'Period'} value={String(days)} onChange={d=>{setDays(Number(d) as UsageRequest['days']);reset()}}
          data={[7,30,90,365].map(d=>({value:String(d),label:d+' '+(ru?'дней':'days')}))}/></div>
        <Segment<UsageRequest['interval']> label={ru?'Интервал':'Interval'} value={interval} onChange={setInterval}
          choices={[['day',ru?'По дням':'Days'],['week',ru?'По неделям':'Weeks']]}/>
      </>:<div className="pp-filter"><span>{ru?'Код':'Code'}</span>
        <FieldSelect aria-label={ru?'Код':'Code'} value={code??''} onChange={v=>{setCode(isErrorCode(v)?v:undefined);reset()}}
          data={[{value:'',label:ru?'Все события':'All events'},...codes.map(c=>({value:c,label:c+' · '+(ru?errors[c][1]:faultEnglish[c])}))]}/></div>}
    </div>
    {busy?<p role="status">{ru?'Читаю локальные данные…':'Reading local data…'}</p>:(!connected||state?.error)&&<p role="alert">
      {ru?'Данные недоступны. Проверьте состояние ядра и обновите.':'Data unavailable. Check Core and refresh.'}</p>}
    {data?.kind==='usage'&&<div className="pp-data">
      <Panel title={(ru?'Всего токенов · ':'Total tokens · ')+tokenTotal(data.total).toLocaleString(locale)}>
        <Chart key={interval+days+project} report={data} interval={interval}/>
        <p className="pp-note">{ru?'Итого: ввод + вывод + чтение и запись кэша. Рассуждения уже входят в вывод. Это не стоимость. Неделя с понедельника, крайние периоды могут быть неполными.':
          'Total = input + output + cache reads and writes. Reasoning is included in output. Not a cost estimate. Weeks start on Monday; edge periods can be partial.'}</p>
        {tokenTotal(data.undated)>0&&<p className="pp-note">{ru?'До обновления, без достоверной даты (не в графике): ':'Legacy, undated (not in chart): '}{tokenTotal(data.undated).toLocaleString(locale)}</p>}
      </Panel>
      <Panel title={ru?'Распределение':'Breakdown'} action={<Segment<UsageKey> label={ru?'Группировка':'Group by'} choices={groups} value={group} onChange={g=>{setGroup(g);reset()}}/>}>
        <div className="pp-table-scroll" tabIndex={0}><table className="pp-table">
          <thead><tr><th>{groups.find(([g])=>g===group)?.[1]}</th>{names[locale].map(n=><th key={n}>{n}</th>)}<th>{ru?'Всего':'Total'}</th></tr></thead>
          <tbody>{data.breakdown.map(item=><tr key={item.key??''}><th scope="row"><bdi>{item.name||item.key||nil[group]}</bdi>
            {item.key&&item.name!==item.key&&<small>{item.key}</small>}</th><Counts value={item} locale={locale}/></tr>)}</tbody>
        </table></div>
        {(offset>0||data.more)&&<div className="pp-toolbar"><button type="button" className="pp-button" disabled={!offset} onClick={()=>setOffset(n=>n-50)}>{ru?'Назад':'Previous'}</button>
          <span>{offset+1}–{offset+data.breakdown.length}</span><button type="button" className="pp-button" disabled={!data.more} onClick={()=>setOffset(n=>n+50)}>{ru?'Дальше':'Next'}</button></div>}
      </Panel>
    </div>}
    {data?.kind==='logs'&&<Panel title={ru?'Ошибки и диагностика':'Errors and diagnostics'} action={<span className="pp-note">{round(data.bytes)} / {round(data.capacity)} MiB</span>}>
      <p className="pp-note">{ru?'Метка связывает ошибки одного ответа. Журнал со служебными файлами занимает до 500 МБ. Старые записи удаляются автоматически. Чаты, адреса и ключи в журнал не попадают.':
        'Matching IDs group errors from one reply. Logs including temporary files stay under 500 MB. Older entries expire automatically. No chat text, URLs or keys.'}</p>
      {!!data.entries.length&&<div className="pp-toolbar">
        <CopyText text={data.entries.map(row=>[new Date(row.at).toISOString(),row.code,row.tool,row.trace,ru?errors[row.code][1]:faultEnglish[row.code]].filter(Boolean).join(' · ')).join('\n')}/>
        <span className="pp-note">{ru?'Записи на этой странице':'Entries on this page'}</span>
      </div>}
      {data.degraded&&<p role="alert">LOG-801 · {ru?errors['LOG-801'][2]:faultEnglish['LOG-801']}</p>}
      {data.entries.length?<div className="pp-table-scroll" tabIndex={0}><table className="pp-table pp-logs">
        <thead><tr><th>{ru?'Время':'Time'}</th><th>{ru?'Код':'Code'}</th><th>{ru?'Что проверить':'What to check'}</th></tr></thead>
        <tbody>{data.entries.map(row=><tr key={row.seq}><td>{new Date(row.at).toLocaleString(locale)}</td><td><code>{row.code}</code>
          {row.tool&&<><br/>{row.tool}</>}{row.trace&&<><br/><small className="pp-note">#{row.trace}</small></>}</td>
          <td>{ru?<><strong>{errors[row.code][1]}</strong><br/>{errors[row.code][2]}</>:faultEnglish[row.code]}</td></tr>)}</tbody>
      </table></div>:!data.degraded&&<p className="pp-empty">{ru?'По этому фильтру записей нет.':'No records match this filter.'}</p>}
      {(pages.length>0||data.more)&&<div className="pp-toolbar"><button type="button" className="pp-button" disabled={!pages.length} onClick={()=>setPages(p=>p.slice(0,-1))}>{ru?'Новее':'Newer'}</button>
        <button type="button" className="pp-button" disabled={!data.more} onClick={()=>setPages(p=>[...p,data.entries.at(-1)!.seq])}>{ru?'Старше':'Older'}</button></div>}
      <Disclosure label={<>{ru?'Справочник кодов':'Error catalog'}</>}>{codes.map(k=><p key={k}><code>{k}</code> · {ru?errors[k].join(' · '):faultEnglish[k]}</p>)}</Disclosure>
    </Panel>}
  </Surface>
}
