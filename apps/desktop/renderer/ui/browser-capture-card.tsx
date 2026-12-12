import {Button} from '@mantine/core'
import {Icon} from './lucide'
import {createContext,useContext,useEffect,useRef,useState} from 'react'
import {isBrowserCapture,MAX_BROWSER_CAPTURE_BYTES,type BrowserCapture,type BrowserCaptureView} from '../../../../packages/contracts/browser-capture'
import {useInterfaceLocale} from '../locale-provider'

function CaptureLocation({view,ru}:{view:BrowserCaptureView;ru:boolean}){
  const {clip,pageWidth,pageHeight,viewportWidth,viewportHeight,site}=view
  const page=(ru?'Страница ':'Page ')+pageWidth+' × '+pageHeight
  return <div className="pipa-capture-location">
    <div className="pipa-capture-map" role="img" aria-label={page} title={page}
      style={{aspectRatio:Math.max(.5,Math.min(1.6,pageWidth/pageHeight))}}>
      <span style={{left:clip.x/pageWidth*100+'%',top:clip.y/pageHeight*100+'%',
        width:clip.width/pageWidth*100+'%',height:clip.height/pageHeight*100+'%'}}/>
    </div>
    <div>
      <strong dir="auto">{site}</strong>
      <div>{ru?'Экран':'Viewport'} {viewportWidth} × {viewportHeight} · {ru?'Фрагмент':'Region'} {clip.width} × {clip.height}</div>
      <div>{ru?'От левого края':'From left'} {clip.x} px · {ru?'сверху':'from top'} {clip.y} px</div>
    </div>
  </div>
}

export function BrowserCaptureCard({capture,delivery,view}:{capture:BrowserCapture;delivery?:'pending'|'image'|'text';view?:BrowserCaptureView}){
  const {locale}=useInterfaceLocale(),ru=locale==='ru'
  const host=useRef<HTMLElement>(null)
  const [ready,preview]=useState(false)
  const open=useContext(OpenCapture)
  useEffect(()=>{
    const element=host.current
    if(!element)return
    const observer=new IntersectionObserver(entries=>{
      if(!entries.some(entry=>entry.isIntersecting))return
      preview(true);observer.disconnect()
    },{rootMargin:'100px'})
    observer.observe(element)
    return()=>observer.disconnect()
  },[capture.id])
  const observed=useCapture(capture,ready)
  const title=ru?'Снимок браузера':'Browser screenshot'
  const mode=view?.mode
  const area=mode&&(ru?{viewport:'Видимая область',full:'Вся страница',element:'Элемент',region:'Область'}:
    {viewport:'Viewport',full:'Full page',element:'Element',region:'Region'})[mode]
  const source=view?.background===false?(ru?'Общая вкладка':'Shared tab'):(ru?'Фоновый браузер':'Background browser')
  return <figure className="pipa-browser-capture" ref={host} data-browser-capture={capture.id} data-region={view?true:undefined}>
    <figcaption><strong>{view||delivery?source:title}{area&&' · '+area}</strong>
      {!view&&<span>{capture.width} × {capture.height} · PNG</span>}
      {delivery&&<small> · {delivery==='image'?(ru?'С изображением для модели':'Image included for model'):
        delivery==='text'?(ru?'Модели только текст':'Text only for model'):(ru?'Локальное превью':'Local preview')}</small>}
    </figcaption>
    {view&&<CaptureLocation view={view} ru={ru}/>}
    <button className="pipa-capture-open" type="button" disabled={observed?.failed || !open} onClick={()=>open?.(capture)}
      aria-label={ru?'Открыть снимок':'Open screenshot'}>
      {observed?.url?<img src={observed.url} alt={title} width={Math.min(capture.width,view?520:320)} />:
        <span>{observed?.failed?(ru?'Снимок недоступен':'Screenshot unavailable'):(ru?'Просмотр снимка':'Screenshot preview')}</span>}
    </button>
  </figure>
}

export const OpenCapture=createContext<((capture:BrowserCapture)=>void)|undefined>(undefined)

function useCapture(capture:BrowserCapture,ready:boolean){
  const [state,display]=useState<{id:string;url?:string;failed?:true}>()
  useEffect(()=>{
    if(!ready)return
    let active=true,url:string|undefined
    const {id,projectId,conversationId,turnId}=capture
    void window.piPa.readBrowserCapture({id,projectId,conversationId,turnId}).then(reply=>{
      if(!active)return
      if(!reply||!isBrowserCapture(reply.capture)||reply.capture.id!==id||reply.capture.turnId!==turnId||
        reply.capture.projectId!==projectId||reply.capture.conversationId!==conversationId||
        !(reply.bytes instanceof Uint8Array)||reply.bytes.byteLength!==capture.sizeBytes||
        reply.bytes.byteLength>MAX_BROWSER_CAPTURE_BYTES){display({id,failed:true});return}
      const copy=new Uint8Array(reply.bytes)
      url=URL.createObjectURL(new Blob([copy.buffer],{type:'image/png'}))
      display({id,url})
    },()=>{if(active)display({id,failed:true})})
    return()=>{active=false;if(url)URL.revokeObjectURL(url)}
  },[ready,capture.id,capture.projectId,capture.conversationId,capture.turnId,capture.sizeBytes])
  const observed=state?.id===capture.id?state:undefined
  return observed
}

export function CaptureViewer({capture,close}:{capture:BrowserCapture;close:()=>void}){
  const ru=useInterfaceLocale().locale==='ru'
  const title=ru?'Снимок браузера':'Browser screenshot'
  const image=useCapture(capture,true)
  const [original,setOriginal]=useState(false)
  const [broken,setBroken]=useState(false)
  return <section className="pp-capture-viewer" aria-label={title} onKeyDown={event=>{
    if(event.key==='Escape'){event.stopPropagation();close()}
  }}>
    <header>
      <span>{capture.width} × {capture.height} · PNG</span>
      <Button variant="default" size="compact-xs" disabled={!image?.url} aria-pressed={original}
        onClick={()=>setOriginal(!original)}>{original?(ru?'Вписать':'Fit'):'100%'}</Button>
      <button type="button" className="dock-icon" onClick={close} aria-label={ru?'Закрыть снимок':'Close screenshot'}><Icon name="close"/></button>
    </header>
    <div key={String(original)} className="pp-media-preview" data-original={original} tabIndex={0}>
      {broken||image?.failed?<p role="status">{ru?'Снимок недоступен':'Screenshot unavailable'}</p>:
        image?.url?<img alt={title} src={image.url} onError={()=>setBroken(true)}/>:
          <p role="status">{ru?'Чтение из профиля…':'Loading from this profile…'}</p>}
    </div>
  </section>
}
