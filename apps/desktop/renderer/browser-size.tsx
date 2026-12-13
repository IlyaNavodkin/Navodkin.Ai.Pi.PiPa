import {useLayoutEffect,useRef,useState,type PointerEvent} from 'react'
import {viewportDimension,viewportMin,viewportMax,type BrowserSize} from '../../../packages/contracts/browser-workspace'
import {Icon} from './ui/lucide'
import './browser-size.css'

type Props={size:BrowserSize;ru:boolean;change:(size:BrowserSize)=>void}
export function SizeFields({size,ru,change}:Props){
  const width = useRef<HTMLInputElement>(null)
  const height = useRef<HTMLInputElement>(null)
  function dimension(input:HTMLInputElement|null, fallback:number){
    return input && Number.isFinite(input.valueAsNumber) ? viewportDimension(input.valueAsNumber) : fallback
  }
  function field(axis:keyof BrowserSize,label:string){
    return <input ref={axis==='width'?width:height} aria-label={label} type="number" min={viewportMin} max={viewportMax}
      key={axis+size[axis]} defaultValue={size[axis]} onFocus={event=>event.currentTarget.select()}
      onKeyDown={event=>{
        if(event.key==='Enter'||event.key==='Escape'){
          event.stopPropagation()
          if(event.key==='Escape')event.currentTarget.value=String(size[axis])
          event.currentTarget.blur()
        }
      }}
      onBlur={event=>{
        // The previous field's resize can still be in flight across Electron IPC.
        const next={width:dimension(width.current,size.width),height:dimension(height.current,size.height)}
        event.currentTarget.value=String(next[axis])
        if(next[axis]!==size[axis])change(next)
      }}/>
  }
  return <div className="browser-strip pp-size-fields">
    {field('width',ru?'Ширина экрана':'Viewport width')}<Icon name="close" size={13}/>
    {field('height',ru?'Высота экрана':'Viewport height')}<span>px</span>
  </div>
}

type Axis='width'|'height'|'both'
export function SizeHandles({size,ru,change}:Props){
  const frame=useRef<HTMLDivElement>(null)
  const [available,setAvailable]=useState({width:0,height:0})
  const pending=useRef(0)
  const drag=useRef<{id:number;start:BrowserSize;x:number;y:number;scale:number}|null>(null)
  useLayoutEffect(()=>{
    const observer=new ResizeObserver(([entry])=>{
      const {width,height}=entry.contentRect
      setAvailable({width,height})
    })
    observer.observe(frame.current!.parentElement!)
    return ()=>{observer.disconnect();cancelAnimationFrame(pending.current)}
  },[])
  const scale=Math.min(1,available.width/size.width,available.height/size.height)
  function move(event:PointerEvent<HTMLButtonElement>,axis:Axis,final=false){
    const start=drag.current
    if(!start||start.id!==event.pointerId)return
    const width=axis==='height'?start.start.width:viewportDimension(start.start.width+2*(event.clientX-start.x)/start.scale)
    const height=axis==='width'?start.start.height:viewportDimension(start.start.height+2*(event.clientY-start.y)/start.scale)
    cancelAnimationFrame(pending.current)
    if(final)drag.current=null
    if(width===size.width&&height===size.height&&!final)return
    if(final)change({width,height})
    else pending.current=requestAnimationFrame(()=>change({width,height}))
  }
  function handle(axis:Axis,label:string){
    return <button type="button" className={'pp-resize-'+axis} aria-label={label} title={label}
      onPointerDown={event=>{
        if(!scale||event.button!==0||!event.isPrimary)return
        event.currentTarget.setPointerCapture(event.pointerId)
        drag.current={id:event.pointerId,start:size,x:event.clientX,y:event.clientY,scale}
      }}
      onPointerMove={event=>move(event,axis)}
      onPointerUp={event=>move(event,axis,true)}
      onLostPointerCapture={()=>{drag.current=null;cancelAnimationFrame(pending.current)}}
      onKeyDown={event=>{
        const step=event.shiftKey?10:1
        const dx=axis==='height'?0:event.key==='ArrowRight'?step:event.key==='ArrowLeft'?-step:0
        const dy=axis==='width'?0:event.key==='ArrowDown'?step:event.key==='ArrowUp'?-step:0
        if(!dx&&!dy)return
        event.preventDefault()
        change({width:viewportDimension(size.width+dx),height:viewportDimension(size.height+dy)})
      }}/>
  }
  return <div className="pp-size-frame" ref={frame} style={{width:Math.round(size.width*scale),height:Math.round(size.height*scale)}}>
    {handle('width',ru?'Изменить ширину экрана':'Resize viewport width')}
    {handle('height',ru?'Изменить высоту экрана':'Resize viewport height')}
    {handle('both',ru?'Изменить размер экрана':'Resize viewport')}
  </div>
}
