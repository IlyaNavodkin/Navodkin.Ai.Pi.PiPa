import {useEffect,useLayoutEffect,useRef,useState} from 'react'
import {type BrowserAnnotation} from '../../../packages/contracts/browser'
import {samePick,type PickFrame,type PickScope,type PickItem} from '../../../packages/contracts/browser-picker'
import type {Turn} from '../../../packages/contracts'
import {useInterfaceLocale} from './locale-provider'
import {mountAnnotationEditor,roleNames as names} from './ui/annotation-editor'
import './browser-selection.css'

const drafts=new Map<string,{owner:PickScope;bytes:Uint8Array}>()
export function forgetMark(mark?:{id:string}){if(mark)drafts.delete(mark.id)}
function imageUrl(bytes:Uint8Array){return URL.createObjectURL(new Blob([new Uint8Array(bytes)],{type:'image/png'}))}
function ownerOf(frame:PickFrame):PickScope{
  const {id,projectId,conversationId,tabId,documentId}=frame
  return {id,projectId,conversationId,tabId,documentId}
}

export function BrowserMarkCard({annotation:a,turn}:{annotation:BrowserAnnotation;turn?:Turn}){
  const {locale}=useInterfaceLocale(),ru=locale==='ru'
  const [preview,setPreview]=useState<{key:string;url:string|null}>()
  const {mark:m,projectId,conversationId,tabId,documentId}=a
  const tag=[projectId,conversationId,tabId,documentId,m?.id,turn?.id].join('/')
  const ref=useRef<HTMLElement>(null)
  useEffect(()=>{
    if(!m)return
    let active=true,url:string|undefined
    function receive(bytes?:Uint8Array){
      if(!active)return
      if(bytes)url=imageUrl(bytes)
      setPreview({key:tag,url:url??null})
    }
    const scope={id:m.id,projectId,conversationId,tabId,documentId}
    const get=()=>{
      if(!turn){
        const draft=drafts.get(m.id)
        receive(draft&&samePick(draft.owner,scope)?draft.bytes:undefined)
      }else if(turn.conversationId!==conversationId)receive()
      else void window.piPa.readBrowserCapture({id:m.id,projectId,conversationId,turnId:turn.id}).then(result=>{
        const c=result?.capture
        receive(c&&c.id===m.id&&c.projectId===projectId&&c.conversationId===conversationId&&c.tabId===tabId&&
          c.documentId===documentId&&c.turnId===turn.id&&result?.bytes.length===c.sizeBytes?result.bytes:undefined)
      },()=>receive())
    }
    const eye=new IntersectionObserver(entries=>{if(active&&entries.some(e=>e.isIntersecting)){eye.disconnect();get()}},{rootMargin:'160px'})
    if(ref.current)eye.observe(ref.current)
    return ()=>{active=false;eye.disconnect();if(url)URL.revokeObjectURL(url)}
  },[tag])
  if(!m)return null
  const title=m.kind==='element'?(ru?names[m.role]:m.role)+(m.order&&m.order.total>1?
    ' '+m.order.ordinal+(ru?' из ':' of ')+m.order.total:''):(ru?'Область':'Region')
  const box=m.box
  const address=new URL(a.url)
  return <figure className="pp-mark-card" ref={ref}>
    {preview?.key===tag&&preview.url?<img alt={title} src={preview.url}/>:<span>{preview?.key===tag?
      (ru?'Нет локального превью':'Local preview unavailable'):(ru?'Загрузка…':'Loading…')}</span>}
    <figcaption><strong>{title}</strong> · {a.sendImage?(ru?'PNG для модели':'PNG for model'):(ru?'локальный снимок':'local crop')} · <time dateTime={m.capturedAt}>
      {new Date(m.capturedAt).toLocaleString(locale)}</time>
      <small>{address.protocol==='pipa-project:'?address.pathname:address.hostname} · {m.viewportWidth} × {m.viewportHeight} · {ru?'выделено':'selection'} {Math.round(box.width/100)} × {Math.round(box.height/100)}%</small>
    </figcaption>
  </figure>
}


type EditorProps={
  frame:PickFrame
  full:boolean
  remaining:number
  initialNote:string
  onNote:(note:string)=>void
  onCommitting:(busy:boolean)=>void
  onAttach:(annotations:BrowserAnnotation[])=>void
  onCancel:()=>void
}
export function BrowserSelection(props:EditorProps){
  const {locale}=useInterfaceLocale()
  const ref=useRef<HTMLDivElement>(null)
  const {frame,full}=props
  const callbacks=useRef(props)
  const editor=useRef<ReturnType<typeof mountAnnotationEditor>|null>(null)
  useLayoutEffect(()=>{callbacks.current=props})
  useLayoutEffect(()=>{
    if(!ref.current)return
    let live=true
    const owner=ownerOf(frame)
    async function attach(items:PickItem[]){
      if(!items.length||items.length>callbacks.current.remaining)throw Error()
      callbacks.current.onCommitting(true)
      try{
        const result=await window.piPa.pickBrowser({...owner,type:'attachMany',items})
        if(!live)return
        if(result.kind!=='attachedMany'||result.items.length!==items.length||result.items[0]?.annotation.mark?.id!==owner.id||
          result.items.some(({annotation:a})=>!a.mark||!samePick(owner,{...a,id:owner.id}))||
          new Set(result.items.map(item=>item.annotation.mark!.id)).size!==items.length)throw Error()
        for(const {annotation,bytes} of result.items){
          const id=annotation.mark!.id
          if(drafts.size>=32)drafts.delete(drafts.keys().next().value!)
          drafts.set(id,{owner:{...owner,id},bytes})
        }
        callbacks.current.onAttach(result.items.map(item=>item.annotation))
      }finally{if(live)callbacks.current.onCommitting(false)}
    }
    const view=mountAnnotationEditor(ref.current,{
      frame,locale,full:callbacks.current.full,initialNote:callbacks.current.initialNote,
      onNote:note=>callbacks.current.onNote(note),onCancel:()=>callbacks.current.onCancel(),
      remaining:callbacks.current.remaining,onAttachMany:attach,onAttach:(selection,note)=>attach([{selection,note}])
    })
    editor.current=view
    return ()=>{live=false;editor.current=null;view.destroy()}
  },[frame,locale])
  useLayoutEffect(()=>{editor.current?.setFull(full)},[full])
  useLayoutEffect(()=>{editor.current?.setRemaining(props.remaining)},[props.remaining])
  return <div ref={ref}/>
}
