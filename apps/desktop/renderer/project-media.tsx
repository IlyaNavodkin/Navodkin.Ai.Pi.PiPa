import type {DraftFile} from './attachment-chip'
import { useEffect, useLayoutEffect, useRef, useState, type DragEvent } from 'react'
import { isProjectFileSegment, isProjectPathShape, MAX_ATTACHED_FILE_CHARACTERS, MAX_ATTACHED_FILES, projectMediaType,
  type ProjectFileAttachment, type ProjectMediaResult } from '../../../packages/contracts/files'
import { useInterfaceLocale } from './locale-provider'
import { projectMessages } from './project-messages'

const dragType='application/x-pipa-project-path'
export function projectDrag(projectId:string,segments:string[],directory:boolean) {
  return {draggable:true,onDragStart(event:DragEvent) {
    event.dataTransfer.effectAllowed='copy'
    event.dataTransfer.setData(dragType,JSON.stringify({projectId,segments,directory}))
  }}
}

function blob(result:Extract<ProjectMediaResult,{status:'ok'}>) {
  const data=atob(result.base64)
  const bytes=new Uint8Array(data.length)
  for(let i=0;i<data.length;i++)bytes[i]=data.charCodeAt(i)
  return new Blob([bytes],{type:result.mime})
}

export function ProjectMedia({result,name}:{result:ProjectMediaResult;name:string}) {
  const {locale}=useInterfaceLocale()
  const [url,setUrl]=useState<string>()
  const [failed,fail]=useState(false)
  useEffect(()=>{
    fail(false)
    if(result.status!=='ok')return
    const src=URL.createObjectURL(blob(result))
    setUrl(src)
    return ()=>URL.revokeObjectURL(src)
  },[result])
  if(result.status!=='ok'||failed)return <p role="status" className="project-files-notice">{
    failed||result.status==='ok'?(locale==='ru'?'Не удалось воспроизвести файл':'Cannot decode file'):
    result.status==='too_large'?(locale==='ru'?'Для просмотра доступны файлы до 16 МиБ':'Media preview limit is 16 MiB'):
    projectMessages[locale].files.issues[result.status]}</p>
  return <div className="pp-media-preview">{url&&(result.mime.startsWith('audio/')
    ?<audio src={url} controls preload="metadata" aria-label={name} onError={()=>fail(true)}/>
    :<img src={url} alt={name} onError={()=>fail(true)}/>)}</div>
}

type Options={
  conversationId?:string;projectId?:string;files?:ProjectFileAttachment[]
  onAttachFile?(file:DraftFile):void
  addImage?:(files:File[])=>void
}
export function useProjectDrop(options:Options) {
  const {locale}=useInterfaceLocale()
  const labels=projectMessages[locale].files
  const [reading,setReading]=useState(false)
  const [issue,setIssue]=useState('')
  const [over,setOver]=useState(false)
  const latest=useRef(options)
  useLayoutEffect(()=>{latest.current=options})
  const generation=useRef(0)
  useLayoutEffect(()=>{
    setIssue('');setReading(false);setOver(false)
    return ()=>{generation.current++}
  },[options.projectId,options.conversationId])
  const picker=useRef<HTMLInputElement>(null)
  async function pick(file?:File) {
    const {projectId,onAttachFile,addImage}=options
    if(!file||!projectId||!onAttachFile||reading)return
    setIssue('')
    if(file.type.startsWith('image/')&&addImage){addImage([file]);return}
    const epoch=generation.current
    setReading(true)
    try {
      if(!isProjectFileSegment(file.name)||file.size>MAX_ATTACHED_FILE_CHARACTERS*4)throw Error()
      const text=new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer())
      if(epoch!==generation.current||!latest.current.onAttachFile)return
      if(text.length>MAX_ATTACHED_FILE_CHARACTERS||text.includes('\0'))throw Error()
      const files=latest.current.files??[]
      if(files.length>=MAX_ATTACHED_FILES&&!files.some(item=>item.local&&item.segments[0]===file.name)){
        setIssue(labels.attachmentsFull);return
      }
      latest.current.onAttachFile({projectId,local:true,segments:[file.name],text})
    }catch{
      if(epoch===generation.current)setIssue(locale==='ru'
        ?'Выберите текстовый файл UTF-8 до 12 000 символов или изображение PNG, JPEG, WebP.'
        :'Choose a UTF-8 text file up to 12,000 characters or a PNG, JPEG or WebP image.')
    }finally{if(epoch===generation.current)setReading(false)}
  }
  async function onDrop(event:DragEvent) {
    if(!event.dataTransfer.types.includes(dragType))return
    event.preventDefault()
    setOver(false)
    if(reading||!options.onAttachFile)return
    const epoch=generation.current
    setReading(true);setIssue('')
    try {
      const {projectId,segments,directory}=JSON.parse(event.dataTransfer.getData(dragType))
      if(!options.projectId||projectId!==options.projectId||!isProjectPathShape(segments)||!segments.length||typeof directory!=='boolean')throw Error()
      const name=segments.at(-1)!
      const path=segments.join('/')
      const insertPath=()=>{
        const files=latest.current.files??[]
        if(files.some(item=>!item.local&&item.segments.join('/')===path))return
        if(files.length>=MAX_ATTACHED_FILES){setIssue(labels.attachmentsFull);return}
        latest.current.onAttachFile?.({projectId,segments,text:'',reference:directory?'folder':'file'})
      }
      const media=projectMediaType(name)
      if(directory||media&&(!media.startsWith('image/')||!options.addImage))return insertPath()
      const result=await window.piPa.request({type:media?'project.files.media':'project.files.read',projectId,segments})
      if(epoch!==generation.current||!latest.current.onAttachFile)return
      if(!('kind' in result)||(result.kind!=='file'&&result.kind!=='media'))throw Error()
      if(result.status!=='ok'){
        if(['too_large','binary','invalid_utf8'].includes(result.status))return insertPath()
        setIssue(labels.issues[result.status]);return
      }
      if(result.kind==='media') {
        if(!latest.current.addImage||!['image/png','image/jpeg','image/webp'].includes(result.mime))return insertPath()
        latest.current.addImage([new File([blob(result)],name,{type:result.mime})])
        return
      }
      if(result.text.length>MAX_ATTACHED_FILE_CHARACTERS)return insertPath()
      const files=latest.current.files??[]
      if(files.length>=MAX_ATTACHED_FILES&&!files.some(item=>!item.local&&item.segments.join('/')===path)){setIssue(labels.attachmentsFull);return}
      latest.current.onAttachFile({projectId,segments,text:result.text})
    }catch{if(generation.current===epoch)setIssue(labels.issues.unreadable)}
    finally{if(generation.current===epoch)setReading(false)}
  }
  return {reading,issue,picker,pick,handlers:{'data-file-over':over||undefined,onDrop,
    onDragOver(event:DragEvent){
      if(!event.dataTransfer.types.includes(dragType))return
      event.preventDefault()
      event.dataTransfer.dropEffect=options.onAttachFile&&!reading?'copy':'none'
      setOver(Boolean(options.onAttachFile&&!reading))
    },
    onDragLeave(event:DragEvent){if(!event.currentTarget.contains(event.relatedTarget as Node|null))setOver(false)}
  }}
}
