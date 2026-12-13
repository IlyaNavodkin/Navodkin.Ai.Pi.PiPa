import {useLayoutEffect,useRef,useState,type KeyboardEvent} from 'react'
import {TextInput} from '@mantine/core'
import type {BrowserCommand,BrowserState,BrowserTabState} from '../../../packages/contracts/browser'
import {browserShortcut,deviceSizes,zoomSteps,type BrowserShortcut,type BrowserDevice} from '../../../packages/contracts/browser-workspace'
import {MenuSelect} from './ui/menu-select'
import {SizeFields,SizeHandles} from './browser-size'
import {Icon} from './ui/lucide'

type Panel='find'|'history'|'tools'|null
type Options={
  projectId:string;conversationId:string|null;tab?:BrowserTabState;current:BrowserState|null
  command:(request:BrowserCommand)=>Promise<boolean>;resetAddress:()=>void;disabled:boolean;ru:boolean
}

export function useBrowserTools({projectId,conversationId,tab,current,command,resetAddress,disabled,ru}:Options){
  const location=useRef<HTMLInputElement>(null)
  const search=useRef<HTMLInputElement>(null)
  const [panel,setPanel]=useState<Panel>(null)
  const [query,setQuery]=useState('')
  const [filter,setFilter]=useState('')
  const [cleared,setCleared]=useState(false)
  const [confirm,setConfirm]=useState<string>()
  const findLabel=ru?'Найти на странице':'Find in page'
  const historyLabel=ru?'История чата в браузере':'Browsing history for this chat'
  const toolsLabel=ru?'Настройки страницы':'Page controls'
  const closeLabel=ru?'Закрыть панель':'Close panel'
  const zoom=tab?.zoom??100
  const origin=tab?.url&&/^https?:/.test(tab.url)?new URL(tab.url).origin:undefined
  const device=tab?.device??'auto'
  const resize=(device:BrowserDevice)=>{if(tab)void command({type:'device',projectId,tabId:tab.id,device})}
  const sizes=[
    {value:'auto',label:ru?'По панели':'Fit panel'},
    {value:'phone',label:(ru?'Телефон':'Phone')+' · '+deviceSizes.phone.join(' × ')},
    {value:'tablet',label:(ru?'Планшет':'Tablet')+' · '+deviceSizes.tablet.join(' × ')},
    {value:'desktop',label:(ru?'Компьютер':'Desktop')+' · '+deviceSizes.desktop.join(' × ')},
    {value:'custom',label:ru?'Свой размер':'Custom size'},
  ] as const
  const handles=typeof device==='object'&&!disabled&&<SizeHandles key={tab?.id} size={device} ru={ru} change={resize}/>
  const download= current?.download
  const result=tab?.matches?.query===query?tab.matches:undefined
  const zoomOut=zoomSteps.filter(n=>n<zoom).at(-1)
  const zoomIn=zoomSteps.find(n=>n>zoom)

  function find(value:string,direction?:'next'|'previous'){
    setQuery(value)
    if(tab)void command({type:'find',projectId,tabId:tab.id,query:value,direction})
  }
  function show(next:Panel){
    if(panel==='find'&&next!=='find')find('')
    setPanel(next)
    setConfirm(undefined)
    setCleared(false)
    if(next==='history')setFilter('')
    if(next==='find')requestAnimationFrame(()=>{search.current?.focus();search.current?.select()})
  }
  function focusAddress(){location.current?.focus();location.current?.select()}
  function shortcut(action:BrowserShortcut){
    if(disabled)return
    switch(action){
      case 'address': focusAddress();return
      case 'find': case 'history':show(action);return
      case 'zoomIn':case 'zoomOut':case 'zoomReset':{
        const percent=action==='zoomIn'?zoomIn:action==='zoomOut'?zoomOut:100
        if(percent)void command({type:'zoom',projectId,percent})
        return
      }
      case 'mobile':void command({type:'device',projectId,device:device==='phone'?'auto':'phone'});return
    }
    resetAddress()
    if(action==='new')void command({type:'tab.new',projectId}).then(ok=>{if(ok)focusAddress()})
    else if(action==='restore')void command({type:'tab.restore',projectId})
    else if(action==='close'){if(tab)void command({type:'tab.close',projectId,tabId:tab.id})}
    else if(action==='next'||action==='previous'){
      const tabs=current?.tabs??[]
      const index=tabs.findIndex(t=>t.id===tab?.id)
      if(index>=0)void command({type:'tab.select',projectId,tabId:tabs[(index+(action==='next'?1:-1)+tabs.length)%tabs.length].id})
    }else void command({type:action,projectId})
  }
  function onKeyDown(event:KeyboardEvent){
    if(event.defaultPrevented||disabled||event.nativeEvent.isComposing)return
    const key=browserShortcut(event.key,event.code,event.ctrlKey||event.metaKey,event.shiftKey,event.altKey)
    if(event.key==='Escape'&&panel){
      if(event.currentTarget.querySelector('.pp-menu-select[aria-expanded=true]'))return
      show(null);focusAddress()
    }
    else if(event.key==='Escape'&&event.target===location.current)resetAddress()
    else if(key)shortcut(key)
    else return
    event.preventDefault()
    event.stopPropagation()
  }
  useLayoutEffect(()=>window.piPa.onBrowserShortcut?.(event=>{
    if(event.projectId===projectId&&event.conversationId===conversationId)shortcut(event.action)
  }))
  useLayoutEffect(()=>{
    setPanel(null);setQuery('');setFilter('');resetAddress()
    location.current?.closest('.project-browser')?.querySelector('.browser-tab[data-active]')?.scrollIntoView({block:'nearest',inline:'nearest'})
  },[projectId,conversationId,tab?.id])
  useLayoutEffect(()=>{
    setConfirm(undefined);setCleared(false)
    if(panel==='find'){setPanel(null);setQuery('')}
  },[tab?.documentId])
  const settings=<button type="button" className="dock-icon" aria-label={toolsLabel} title={toolsLabel} aria-expanded={panel==='tools'}
    onClick={()=>show(panel==='tools'?null:'tools')}><Icon name="controls" size={15}/></button>
  const menuLabel=ru?'Меню браузера':'Browser menu'
  const buttons=<>
    <button type="button" className="dock-icon" aria-label={menuLabel} title={menuLabel} aria-haspopup="menu" disabled={disabled||!tab}
      onClick={()=>{if(tab)void command({type:'page.menu',projectId,tabId:tab.id})}}><Icon name="more" size={16}/></button>
  </>
  const close=<button type="button" className="dock-icon" aria-label={closeLabel} onClick={()=>show(null)}><Icon name="close"/></button>
  const controls=<div className="browser-controls" inert={disabled}>
    {panel==='find'&&<div className="browser-strip">
      <TextInput className="browser-location" size="xs" ref={search} aria-label={findLabel} placeholder={findLabel}
        value={query} maxLength={512} onChange={event=>find(event.currentTarget.value)}
        onKeyDown={event=>{if(event.key==='Enter'){event.preventDefault();find(query,event.shiftKey?'previous':'next')}}}/>
      <output>{result?result.active+' / '+result.total:''}</output>
      <button className="dock-icon" disabled={!result?.total} aria-label={ru?'Предыдущее совпадение':'Previous match'} onClick={()=>find(query,'previous')}><Icon name="arrow-up"/></button>
      <button className="dock-icon" disabled={!result?.total} aria-label={ru?'Следующее совпадение':'Next match'} onClick={()=>find(query,'next')}><Icon name="arrow-down"/></button>
      {close}
    </div>}
    {panel==='tools'&&<>
      <div className="browser-strip">
        <button className="dock-icon" disabled={!zoomOut} aria-label={ru?'Уменьшить':'Zoom out'} onClick={()=>shortcut('zoomOut')}><Icon name="minus"/></button>
        <button className="pp-button" title="Ctrl+0" onClick={()=>shortcut('zoomReset')}>{zoom}%</button>
        <button className="dock-icon" disabled={!zoomIn} aria-label={ru?'Увеличить':'Zoom in'} onClick={()=>shortcut('zoomIn')}><Icon name="plus"/></button>
        <MenuSelect label={ru?'Размер экрана':'Viewport'} value={typeof device==='object'?'custom':device}
          options={sizes} onChange={next=>resize(next==='custom'?(typeof device==='object'?device:{width:360,height:540}):next)}/>
        {close}
      </div>
      {typeof device==='object'&&<SizeFields key={tab?.id} size={device} ru={ru} change={resize}/>}
      <div className="browser-strip">
        <button className="pp-button" title={historyLabel+' (Ctrl+H)'} onClick={()=>show('history')}>{ru?'История':'History'}</button>
        <button className="pp-button" onClick={()=>{resetAddress();void command({type:'open.html',projectId})}}>{ru?'HTML проекта':'Project HTML'}</button>
        <button className="pp-button" disabled={!origin||!!tab?.loading} onClick={()=>setConfirm(origin)}>{ru?'Данные сайта':'Site data'}</button>
      </div>
      {confirm&&origin===confirm&&<div className="browser-strip">
        <span>{ru?'Удалить cookie и хранилища сайта для всех чатов проекта?':'Clear cookies and storage for all chats in this project?'} {confirm}</span>
        <button className="pp-button" onClick={()=>{
          setConfirm(undefined)
          void command({type:'site.clear',projectId,origin:confirm}).then(setCleared)
        }}>{ru?'Удалить данные':'Clear data'}</button>
        <button className="pp-button" onClick={()=>setConfirm(undefined)}>{ru?'Отмена':'Cancel'}</button>
      </div>}
      {cleared&&<div className="browser-strip" role="status">{ru?'Данные сайта удалены.':'Site data cleared.'}</div>}
    </>}
    {panel==='history'&&<>
      <div className="browser-strip">
        <TextInput size="xs" className="browser-location" value={filter} placeholder={historyLabel} aria-label={historyLabel} onChange={event=>setFilter(event.currentTarget.value)}/>
        {close}
      </div>
      <div className="browser-strip">
        <button className="pp-button" title="Ctrl+Shift+T" disabled={!current?.canReopen} onClick={()=>shortcut('restore')}>{ru?'Вернуть вкладку':'Reopen tab'}</button>
        <button className="pp-button" disabled={!current?.history?.length&&!current?.canReopen} onClick={()=>void command({type:'history.clear',projectId})}>{ru?'Очистить список':'Clear list'}</button>
      </div>
      {current?.history?.filter(page=>(page.title+' '+page.url).toLowerCase().includes(filter.toLowerCase())).map(page=>
        <button className="browser-visit" key={page.url} title={page.url} onClick={()=>{
          show(null);resetAddress();void command({type:'navigate',url:page.url,projectId})
        }}>{page.title||page.url}<small>{page.url}</small></button>)}
    </>}
    {current?.saveFailed&&<div role="alert">{ru?'Ошибка сохранения или чтения вкладок.':'Could not save or read tabs.'}</div>}
    {download&&<div className="browser-download" role="status">{(ru?
      {running:'Загрузка',completed:'Сохранено',interrupted:'Загрузка прервана',cancelled:'Загрузка отменена'}:
      {running:'Downloading',completed:'Saved',interrupted:'Download interrupted',cancelled:'Download cancelled'})[download.status]} · {download.name}</div>}
  </div>
  return {settings,buttons,controls,handles,location,onKeyDown,shortcut}
}
