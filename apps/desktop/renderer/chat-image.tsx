import { useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent } from 'react'
import { MAX_CHAT_PNG_BYTES, type ChatImage } from '../../../packages/contracts/chat-image'
import type { Turn } from '../../../packages/contracts'
import { useInterfaceLocale } from './locale-provider'

// Re-encode pixels only, dropping source metadata. The preview and the SDK use the same PNG.
async function prepare(file: File): Promise<ChatImage> {
  if (!['image/png','image/jpeg','image/webp'].includes(file.type) || file.size > 16*1024*1024) throw Error()
  const bitmap=await createImageBitmap(file)
  try {
    const canvas=document.createElement('canvas')
    const context=canvas.getContext('2d')
    if(!context)throw Error()
    let scale=Math.min(1,1600/bitmap.width,1200/bitmap.height)
    for(let i=0;i<8;i++){
      const width=canvas.width=Math.max(1,Math.floor(bitmap.width*scale))
      const height=canvas.height=Math.max(1,Math.floor(bitmap.height*scale))
      context.drawImage(bitmap,0,0,width,height)
      const base64=canvas.toDataURL('image/png').split(',')[1]
      if(base64 && base64.length<=4*Math.floor(MAX_CHAT_PNG_BYTES/3))return {width,height,base64}
      scale*=0.75
    }
    throw Error()
  }finally{bitmap.close()}
}

export function useImagePaste(scope:string|undefined, image:ChatImage|undefined, attach?: (image:ChatImage)=>void) {
  const {locale}=useInterfaceLocale()
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState<string>()
  const epoch=useRef(0)
  const enabled=Boolean(attach)
  useLayoutEffect(()=>{
    setBusy(false);setError(undefined)
    return ()=>{epoch.current++}
  },[scope,enabled,image])
  function paste(event:ClipboardEvent<HTMLTextAreaElement>) {
    const files=[...event.clipboardData.files].filter(item=>item.type.startsWith('image/'))
    if(!files.length)return
    event.preventDefault()
    addFiles(files)
  }
  function addFiles(files:File[]) {
    if(!attach||busy)return
    if(image||files.length!==1){
      setError(locale==='ru'?'Можно приложить одно изображение к сообщению.':'Attach one image per message.')
      return
    }
    const request=++epoch.current
    setBusy(true);setError(undefined)
    void prepare(files[0]).then(result=>{
      if(request===epoch.current)attach(result)
    },()=>{
      if(request===epoch.current)setError(locale==='ru'?'Не удалось вставить изображение. Нужен PNG, JPEG или WebP до 16 МиБ.':
        'Could not paste this image. Use PNG, JPEG or WebP up to 16 MiB.')
    }).finally(()=>{if(request===epoch.current)setBusy(false)})
  }
  return {paste,addFiles,busy,error}
}

function Preview({image}:{image:ChatImage}) {
  const {locale}=useInterfaceLocale()
  const [url,setUrl]=useState<string>()
  useEffect(()=>{
    const bytes=Uint8Array.from(atob(image.base64),c=>c.charCodeAt(0))
    const src=URL.createObjectURL(new Blob([bytes],{type:'image/png'}))
    setUrl(src)
    return ()=>URL.revokeObjectURL(src)
  },[image])
  return url?<img src={url} alt={locale==='ru'?'Прикреплённое изображение':'Attached image'}/>:null
}

export function DraftImage({image,remove,textOnly}:{image:ChatImage;remove?:()=>void;textOnly:boolean}) {
  const {locale}=useInterfaceLocale()
  const ru=locale==='ru'
  return <div className="pp-chat-image">
    <Preview image={image}/>
    <div><strong>PNG · {image.width} × {image.height}</strong>
      {textOnly?<p role="alert">{ru?'Модель принимает только текст. Выберите другую модель или удалите изображение.':
        'Text-only model. Choose a different model or remove the image.'}</p>:
        <p>{ru?'При отправке изображение получит провайдер Pi.':'Sending will share the image with your Pi provider.'}</p>}</div>
    <button className="pipa-quiet-action" type="button" disabled={!remove} onClick={remove}>
      {ru?'Убрать изображение':'Remove image'}</button>
  </div>
}

export function SavedImage({turn}:{turn:Turn}) {
  const {locale}=useInterfaceLocale()
  const [open,setOpen]=useState(false)
  const [image,setImage]=useState<ChatImage>()
  const [failed,setFailed]=useState(false)
  useEffect(()=>{
    if(!open)return
    let live=true
    setFailed(false)
    void window.piPa.request({type:'chat.image.read',conversationId:turn.conversationId,turnId:turn.id}).then(result=>{
      if(!live)return
      if('kind' in result && result.kind==='chat_image')setImage(result.image)
      else setFailed(true)
    },()=>{if(live)setFailed(true)})
    return ()=>{live=false}
  },[open,turn.conversationId,turn.id])
  return <details className="pp-saved-image" onToggle={event=>{setOpen(event.currentTarget.open);setImage(undefined)}}>
    <summary>{locale==='ru'?'Изображение':'Image'} · {turn.image?.width} × {turn.image?.height}</summary>
    {failed?<p role="alert">{locale==='ru'?'Изображение недоступно.':'Image unavailable.'}</p>:image&&<Preview image={image}/>}
  </details>
}
