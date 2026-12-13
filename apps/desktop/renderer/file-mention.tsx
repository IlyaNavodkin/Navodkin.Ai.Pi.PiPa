import type {DraftFile} from './attachment-chip'
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { MAX_ATTACHED_FILES, MAX_ATTACHED_FILE_CHARACTERS, type FileSuggestions, type ProjectFileAttachment } from '../../../packages/contracts/files'
import { useInterfaceLocale } from './locale-provider'
import { projectMessages } from './project-messages'
import { Icon } from './ui/lucide'

interface Options {
  input: RefObject<HTMLTextAreaElement | null>
  projectId?: string
  scope?: string
  text: string
  files?: ProjectFileAttachment[]
  onChange(text: string): void
  onAttach?(file: DraftFile): void
}

export function useFileMention({input,projectId,scope,text,files,onChange,onAttach}: Options) {
  const {locale}=useInterfaceLocale()
  const labels=projectMessages[locale].files
  const id=useId()
  const [caret,setCaret]=useState<number>()
  const [list,setList]=useState<FileSuggestions>()
  const [index,select]=useState(0)
  const [issue,setIssue]=useState<string>()
  const [reading,setReading]=useState(false)
  const generation=useRef(0)
  const enabled=Boolean(projectId && onAttach)
  const token=enabled && caret!==undefined ? /(?:^|\s)@([^@\r\n]*)$/.exec(text.slice(0,caret)) : null
  const query=token?.[1]
  const matches=list?.matches ?? []
  const active=matches[index]

  useLayoutEffect(()=>{setCaret(undefined)},[scope])
  useLayoutEffect(()=>{
    const epoch=++generation.current
    setList(undefined);select(0);setIssue(undefined);setReading(false)
    if(query===undefined||!projectId)return
    const timer=setTimeout(()=>{
      void window.piPa.request({type:'project.files.suggest',projectId,query}).then(result=>{
        if(generation.current!==epoch)return
        if('kind' in result && result.kind==='file_suggestions')setList(result)
        else setIssue(labels.issues.unreadable)
      },()=>{if(generation.current===epoch)setIssue(labels.issues.unreadable)})
    },120)
    return ()=>{clearTimeout(timer);generation.current++}
  },[scope,projectId,query,text,caret,labels])
  useEffect(()=>{
    if(active)document.getElementById(id+'-'+index)?.scrollIntoView({block:'nearest'})
  },[index,id,active])

  function replace(value:string) {
    if(caret===undefined||query===undefined)return
    const start=caret-query.length-1
    const next=text.slice(0,start)+value+text.slice(caret)
    const position=start+value.length
    onChange(next)
    setCaret(value?position:undefined)
    const node=input.current
    requestAnimationFrame(()=>{
      if(node && node===input.current && node.value===next && document.activeElement===node)
        node.setSelectionRange(position,position)
    })
  }
  async function pick(item:FileSuggestions['matches'][number]) {
    if(!projectId||!onAttach||reading)return
    const path=item.segments.join('/')
    if(files?.some(file=>!file.local&&file.segments.join('/')===path)){replace('');return}
    if((files?.length??0)>=MAX_ATTACHED_FILES){setIssue(labels.attachmentsFull);return}
    if(item.directory){
      onAttach({projectId,segments:item.segments,text:'',reference:'folder'})
      replace('')
      return
    }
    const epoch=generation.current
    setReading(true);setIssue(undefined)
    try {
      const result=await window.piPa.request({type:'project.files.read',projectId,segments:item.segments})
      if(epoch!==generation.current)return
      if(!('kind' in result)||result.kind!=='file')throw Error()
      if(result.status!=='ok'){setIssue(labels.issues[result.status]);return}
      if(result.text.length>MAX_ATTACHED_FILE_CHARACTERS){setIssue(labels.attachmentLimit);return}
      onAttach({projectId,segments:item.segments,text:result.text})
      replace('')
    }catch{if(epoch===generation.current)setIssue(labels.issues.unreadable)}
    finally{if(epoch===generation.current)setReading(false)}
  }
  function keyDown(event:KeyboardEvent<HTMLTextAreaElement>) {
    if(query===undefined||event.nativeEvent.isComposing)return false
    if(event.key==='Escape')setCaret(undefined)
    else if(event.key==='ArrowDown'||event.key==='ArrowUp'){
      if(matches.length)select((index+(event.key==='ArrowDown'?1:-1)+matches.length)%matches.length)
    }else if((event.key==='Enter'&&!event.shiftKey)||(event.key==='Tab'&&!event.shiftKey&&active)){
      if(event.key==='Tab'&&active?.directory)replace('@'+active.segments.join('/')+'/')
      else if(active)void pick(active)
    }else return false
    event.preventDefault()
    return true
  }
  const open=query!==undefined
  const popup=open && <div className="pipa-toolbar-popup pp-mentions" onMouseDown={e=>e.preventDefault()}>
    <div role="listbox" id={id} aria-label={labels.entries} aria-busy={reading||!list&&!issue}>
      {matches.map((item,i)=><button key={item.segments.join('/')} type="button" role="option" tabIndex={-1}
        id={id+'-'+i} aria-selected={i===index} disabled={reading} onClick={()=>{void pick(item)}}>
        <Icon name={item.directory?'folder':'file'} size={15}/><bdi>{item.segments.join('/')}{item.directory?'/':''}</bdi>
      </button>)}
    </div>
    <p role="status">{issue ?? (reading ? labels.reading : !list ? (locale==='ru'?'Поиск файлов…':'Finding files…') :
      list.issue ? labels.issues[list.issue] : !matches.length ? (locale==='ru'?'Нет совпадений':'No matches') :
      list.truncated ? (locale==='ru'?'Показана часть файлов. Уточните путь.':'Partial results. Refine the path.') :
      (locale==='ru'?'↑ ↓ Выбор · Enter Добавить · Tab Открыть папку · Esc Закрыть':'↑ ↓ Select · Enter Add · Tab Open folder · Esc Close'))}</p>
  </div>
  return {popup,keyDown,reading,track:(el:HTMLTextAreaElement)=>{
    setCaret(el.selectionStart===el.selectionEnd?el.selectionStart:undefined)
  },close:()=>setCaret(undefined),aria:open?{
    'aria-controls':id,'aria-autocomplete':'list' as const,'aria-activedescendant':active?id+'-'+index:undefined
  }:{}}
}
