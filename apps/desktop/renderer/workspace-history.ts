import { useLayoutEffect, useRef, useState } from 'react'
import type { NavTab, WorkspaceScreen } from './sidebar'

export type WorkspaceVisit = {
  screen: WorkspaceScreen
  tab: NavTab
  projectId?: string
  chatId?: string
  turnId?: string
  scrollTop?: number
  run?: { projectId:string; runId:string; chatId?:string }
  storage?: {id?:string}
}

export function inSettings(screen:WorkspaceScreen) {
  return screen==='settings'||screen==='examples'||screen==='usage'||screen==='logs'
}

function samePage(a:WorkspaceVisit,b:WorkspaceVisit) {
  return a.screen===b.screen && a.projectId===b.projectId &&
    a.chatId===b.chatId && a.turnId===b.turnId &&
    a.run?.runId===b.run?.runId && a.run?.chatId===b.run?.chatId &&
    !!a.storage===!!b.storage && a.storage?.id===b.storage?.id
}

// Store destinations only. A visit never contains a prompt, an IPC command or a browser URL.
export function useWorkspaceHistory(current: WorkspaceVisit, available:(visit:WorkspaceVisit)=>boolean,
  restore:(visit:WorkspaceVisit)=>void) {
  const viewport = useRef<HTMLDivElement>(null)
  const pending = useRef<WorkspaceVisit | undefined>(undefined)
  const [trail,setTrail]=useState<{back:WorkspaceVisit[];forward:WorkspaceVisit[]}>({back:[],forward:[]})
  const capture=()=>{
    const el=viewport.current
    const away=el && el.scrollHeight-el.scrollTop-el.clientHeight>32
    return {...current,scrollTop:away ? el.scrollTop : undefined}
  }
  // Record explicit selections after React resolves project defaults and batches a run selection.
  // Catalogue refreshes, incoming turns and initial hydration do not create visits.
  useLayoutEffect(()=>{
    const from=pending.current
    pending.current=undefined
    if(from&&!samePage(from,current))setTrail(old=>({back:[...old.back.slice(-99),from],forward:[]}))
  })
  const reachable=(item:WorkspaceVisit)=>!samePage(current,item)&&available(item)
  function step(direction:'back'|'forward',outsideSettings=false) {
    const stack=trail[direction]
    const index=stack.findLastIndex(item=>reachable(item)&&(!outsideSettings||!inSettings(item.screen)))
    if(index<0)return undefined
    return ()=>{
      const other=direction==='back'?'forward':'back'
      pending.current=undefined
      setTrail({...trail,[direction]:stack.slice(0,index),[other]:[...trail[other].slice(-99),capture()]})
      restore(stack[index])
    }
  }
  return {viewport,remember:()=>{pending.current=capture()},back:step('back'),forward:step('forward'),
    exitSettings:step('back',true)}
}
