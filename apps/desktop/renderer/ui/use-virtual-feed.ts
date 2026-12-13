import {ResizingDock} from '../workspace-layout'
import {useCallback,useContext,useLayoutEffect,useMemo,useRef,useState,type RefObject} from 'react'
import {anchoredOffset,offsets,virtualRange} from './virtual-range'
export function useVirtualFeed(scope:string|undefined,keys:readonly string[],viewport:RefObject<HTMLDivElement|null>,follow:RefObject<boolean>){
  const resizing=useContext(ResizingDock)
  const list=useRef<HTMLOListElement>(null)
  const dimensions=useMemo(()=>new Map<string,number>(),[scope])
  const last=useRef<{scope:string|undefined;keys:readonly string[];positions:number[];measured:boolean}|undefined>(undefined)
  const [revision,measure]=useState(0)
  const [position,setPosition]=useState({top:0,height:740})
  const positions=useMemo(()=>offsets(keys,dimensions),[keys,revision,dimensions])
  const origin=useCallback(()=>{
    const host=viewport.current,body=list.current
    return host&&body?body.getBoundingClientRect().top-host.getBoundingClientRect().top+host.scrollTop:0
  },[viewport])
  const onScroll=useCallback(()=>{
    if(resizing)return
    const element=viewport.current
    if(element)setPosition(h=>{const top=Math.max(0,element.scrollTop-origin()),height=element.clientHeight||740
      return h.top===top&&h.height===height?h:{top,height}})
  },[origin,viewport,resizing])
  const range=virtualRange(positions,position.top,position.height)
  function seek(key:string){
    const node=viewport.current,index=keys.indexOf(key)
    if(!node||index<0)return
    node.scrollTop=origin()+positions[index]
    onScroll()
  }
  useLayoutEffect(()=>{
    const element=viewport.current,body=list.current
    if(!element||!body)return
    const previous=last.current
    // A search jump already used real DOM heights. Applying the initial estimates again
    // would move the focused message out of view when ResizeObserver first reports sizes.
    if(previous?.measured&&previous.scope===scope&&previous.positions!==positions&&!follow.current&&previous.keys.length){
      const top=Math.max(0,element.scrollTop-origin())
      const next=anchoredOffset(previous.keys,previous.positions,keys,positions,top)
      if(Math.abs(next-top)>1)element.scrollTop=origin()+next
    }
    last.current={scope,keys,positions,measured:keys.slice(range.start,range.end).every(key=>dimensions.has(key))}
    onScroll()
  },[scope,keys,positions,follow,onScroll,origin,viewport,dimensions,range.start,range.end])
  useLayoutEffect(()=>{
    const body=list.current
    if(!body)return
    // During a drag, text wraps on every frame. Keep the viewport pinned without
    // invalidating React's virtual range for each intermediate set of row heights.
    if(resizing){
      const pin=()=>{
        const host=viewport.current
        if(host && follow.current)host.scrollTop=host.scrollHeight
      }
      // Allow Chromium to skip offscreen Markdown while preserving measured heights.
      const rows=body.querySelectorAll<HTMLElement>('.turn[data-virtual-key]')
      for(const row of rows){
        const measured=dimensions.get(row.dataset.virtualKey!)
        if(!measured)continue
        row.style.containIntrinsicBlockSize=(measured-8)+'px'
        row.style.contentVisibility='auto'
      }
      const observer=new ResizeObserver(pin)
      observer.observe(body)
      return()=>{
        observer.disconnect()
        for(const row of rows){
          row.style.removeProperty('content-visibility')
          row.style.removeProperty('contain-intrinsic-block-size')
        }
        pin()
      }
    }
    if(dimensions.size>keys.length+96){
      const active=new Set(keys)
      for(const key of dimensions.keys())if(!active.has(key))dimensions.delete(key)
    }
    const observer=new ResizeObserver(entries=>{
      let modified=false
      for(const entry of entries){
        const row=entry.target as HTMLElement,key=row.dataset.virtualKey,height=Math.ceil(row.offsetHeight)+8
        if(key&&height>8&&dimensions.get(key)!==height){dimensions.set(key,height);modified=true}
      }
      if(modified)measure(n=>n+1)
    })
    for(const row of body.querySelectorAll('[data-virtual-key]'))observer.observe(row)
    return()=>observer.disconnect()
  },[range.start,range.end,keys,scope,resizing,follow,viewport,dimensions])
  return {list,range,onScroll,seek,resizing}
}
