import {usePanelEscape} from './ui/popovers'
import { Popover } from '@mantine/core'
import { useState, type ReactNode } from 'react'
import { isProjectFileSegment, isProjectPathShape, MAX_ATTACHED_FILES, type ProjectFileAttachment } from '../../../packages/contracts/files'
import { Icon } from './ui/lucide'

// Paths travel in the prompt. Only files with an actual snapshot use the file IPC contract.
export type DraftFile = ProjectFileAttachment & { reference?: 'file' | 'folder' }

export function withPaths(text:string, files:DraftFile[]) {
  const paths=files.filter(file=>file.reference).map(file=>{
    const path=file.segments.join('/')+(file.reference==='folder'?'/':'')
    return '@'+(file.reference==='file'||/\s/.test(path)?JSON.stringify(path):path)
  })
  return paths.length ? [text,...paths].filter(Boolean).join('\n') : text
}

// Only standalone, trailing path references have chip semantics. Never read a file from message text.
export function messagePaths(text:string) {
  const paths:string[]=[]
  while(paths.length<MAX_ATTACHED_FILES){
    const start=text.lastIndexOf('\n')+1
    if(text[start]!=='@')break
    const token=text.slice(start+1)
    const quoted=token.startsWith('"')&&token.endsWith('"')
    if(!quoted&&(!token.endsWith('/')||/\s/.test(token)))break
    const path=quoted?token.slice(1,-1):token
    const segments=path.replace(/\/$/,'').split('/')
    if(!isProjectPathShape(segments)||!segments.every(isProjectFileSegment))break
    paths.unshift(path)
    text=text.slice(0,Math.max(0,start-1))
  }
  return {text,paths}
}

interface Props {
  icon:'folder'|'file'|'globe'
  label:string
  title:string
  removeLabel?:string
  remove?():void
  children:ReactNode
}

export function AttachmentChip({icon,label,title,removeLabel,remove,children}:Props){
  const [boundary,setBoundary]=useState<HTMLElement|null>(null)
  const opened=!!boundary
  const button=usePanelEscape(opened,()=>setBoundary(null))
  return <section className={'chat-annotation pp-chip '+(icon==='globe'?'pp-browser-chip':'pp-chat-file')}
    aria-label={label} onKeyDown={event=>{
      if(remove && event.key==='Backspace' && !event.repeat && event.target instanceof HTMLButtonElement &&
         event.currentTarget.contains(event.target)){
        event.preventDefault()
        remove()
      }
    }}>
    <Popover opened={opened} onDismiss={()=>setBoundary(null)} clickOutsideCapture withinPortal
      middlewares={{flip:true,shift:{boundary:boundary??undefined}}}
      preventPositionChangeWhenVisible={false} position="top-start" shadow="md" width="min(360px, calc(100vw - 28px))" transitionProps={{duration:0}}>
      <Popover.Target>
        <button ref={button} type="button" className="pp-chip-label" title={title} onClick={e=>setBoundary(opened?null:e.currentTarget.closest("main"))}>
          <Icon name={icon} size={14}/><bdi>{title}</bdi>
        </button>
      </Popover.Target>
      <Popover.Dropdown className="pp-chip-preview" onClick={event=>{
        if(event.target instanceof Element && event.target.closest('button'))setBoundary(null)
      }}>{children}</Popover.Dropdown>
    </Popover>
    {remove && <button className="pp-chip-remove" type="button" onClick={remove} aria-label={removeLabel} title={removeLabel}>
      <Icon name="close" size={13}/>
    </button>}
  </section>
}
