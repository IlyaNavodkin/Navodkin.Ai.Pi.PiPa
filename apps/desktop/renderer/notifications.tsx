import {playNotice} from './notice-sounds'
import {useEffect,useRef,useState} from 'react'
import {defaultNotices,noticeLabel,validNoticePrefs,type NoticePrefs,type WorkspaceNotice} from '../../../packages/contracts/notices'
import {useInterfaceLocale} from './locale-provider'
import {Icon} from './ui/lucide'
import './notifications.css'

const key='pipa.notifications.v1'
const read=()=>{try{const saved=JSON.parse(localStorage.getItem(key)??'null');if(validNoticePrefs(saved))return saved}catch{}return {...defaultNotices}}
type Channel=keyof NoticePrefs
const labels:Record<Channel,[string,string]>={
  questions:['Вопрос или согласование','Question or approval'],completed:['Готов ответ или завершён запуск','Reply or workflow completed'],
  issues:['Нужна проверка','Needs attention'],inApp:['В приложении','In app'],system:['Уведомления ОС','System notifications'],sound:['Сигнал','Sound'],
}

export function NoticeSettings(){
  const {locale}=useInterfaceLocale(),ru=locale==='ru'
  const [prefs,set]=useState<NoticePrefs>(read),[failed,error]=useState(false)
  const epoch=useRef(0)
  const save=(name:Channel)=>{
    const version=++epoch.current,next={...prefs,[name]:!prefs[name]}
    set(next);error(false)
    try{localStorage.setItem(key,JSON.stringify(next))}catch{error(true)}
    void window.piPa.setNoticePrefs(next).catch(()=>{if(version===epoch.current)error(true)})
  }
  return <article className="pp-notice-settings"><h2>{ru?'Оповещения':'Notifications'}</h2>
    <p>{ru?'В уведомления не попадает текст переписки. Переход по уведомлению только открывает чат или запуск.':
      'Notification previews never include chat content. Clicking opens the chat or run without taking action.'}</p>
    <div>{([['questions','completed','issues'],['inApp','system','sound']] as const).map((items,i)=><fieldset key={i}>
      <legend>{i?(ru?'Каналы':'Channels'):(ru?'События':'Events')}</legend>
      {items.map(k=><label key={k}><input type="checkbox" checked={prefs[k]} onChange={()=>save(k)}/>{labels[k][ru?0:1]}</label>)}
    </fieldset>)}</div>
    <footer className="pp-cue-samples">
      <span>{ru?'Прослушать':'Preview sounds'}</span>
      {(['completed','questions'] as const).map(kind=><button type="button" className="button button-small"
        key={kind} onClick={()=>void playNotice(kind).catch(()=>error(true))}>
        <Icon name="play" size={14}/>{kind==='completed'?(ru?'Ответ готов':'Reply ready'):(ru?'Вопрос':'Question')}
      </button>)}
    </footer>
    {failed&&<p role="alert">{ru?'Не удалось сохранить настройки. Проверьте их после перезапуска.':'Settings could not be saved. Check after restart.'}</p>}
  </article>
}
type Toast={notice:WorkspaceNotice;failed:boolean}
export function NoticeCenter({open}:{open:(notice:WorkspaceNotice)=>void}){
  const {locale}=useInterfaceLocale(),ru=locale==='ru'
  const [notices,set]=useState<Toast[]>([]),[unavailable,error]=useState(false)
  const route=useRef(open);route.current=open
  const remove=(id:string)=>set(list=>list.filter(x=>x.notice.eventId!==id))
  useEffect(()=>{
    const bridge=window.piPa
    if(!bridge?.onNotice)return
    const off=bridge.onNotice(({notice,action})=>{
      if(action==='sound'){void playNotice(notice.kind).catch(()=>error(true));return}
      if(action==='open'){remove(notice.eventId);route.current(notice);return}
      if(notice.scope==='chat'&&notice.kind==='questions')return
      set(list=>[{notice,failed:action==='failed'},...list.filter(x=>x.notice.eventId!==notice.eventId)].slice(0,4))
    })
    void bridge.setNoticePrefs(read()).catch(()=>error(true))
    return off
  },[])
  useEffect(()=>{
    const timers=notices.filter(t=>t.notice.kind==='completed').map(t=>setTimeout(()=>remove(t.notice.eventId),9500))
    return ()=>{for(const timer of timers)clearTimeout(timer)}
  },[notices])
  return <aside className="pp-notices" aria-label={ru?'Оповещения':'Notifications'} aria-live="polite">
    {unavailable&&<p role="status">{ru?'Канал уведомлений недоступен':'Notifications unavailable'}</p>}
    {notices.map(({notice:n,failed})=><div key={n.eventId} data-tone={n.kind}>
      <button type="button" onClick={()=>{remove(n.eventId);route.current(n)}}><Icon name="bell" size={17}/>
        <span>{noticeLabel(n,locale)}<small>{failed?(ru?'ОС не подтвердила уведомление · APP-003':'OS notification failed · APP-003'):
          n.scope==='run'?(ru?'Открыть запуск':'Open run'):(ru?'Перейти в чат':'Open chat')}</small></span></button>
      <button type="button" aria-label={ru?'Скрыть':'Dismiss'} onClick={()=>remove(n.eventId)}><Icon name="close"/></button>
    </div>)}
  </aside>
}
