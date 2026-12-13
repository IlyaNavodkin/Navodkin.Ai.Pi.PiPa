import {Menu, Popover, createTheme} from '@mantine/core'
import {useEffect,useRef,useState, type ReactNode, type RefObject} from 'react'

const placement = {
  offset: 7, transitionProps: { duration: 0 },
  middlewares: {flip: true, shift: {padding: 10}},
  clickOutsideCapture: true, returnFocus: false,
}
export const overlayTheme=createTheme({components:{
  Menu:Menu.extend({defaultProps:placement}),
  Popover:Popover.extend({defaultProps:placement}),
}})

// Keep native disclosure semantics and grouping. Mantine tracks the trigger as panels resize.
export function ToolbarPopover({className,panelClass='',trigger,label,title,children,root,onToggle,end=false}:{
  className:string; panelClass?:string; trigger:ReactNode; label?:string; title?:string; children:ReactNode
  root?:RefObject<HTMLDetailsElement|null>; onToggle?:(opened:boolean)=>void; end?:boolean
}){
  const local=useRef<HTMLDetailsElement>(null)
  const target=root??local
  const [opened,setOpen]=useState(false)
  return <details ref={target} name="pipa-compose-tools" className={'pipa-toolbar-item '+className}
    onToggle={event=>{
      const value=event.currentTarget.open
      setOpen(value)
      onToggle?.(value)
    }}
    onBlur={event=>{
      if(event.relatedTarget && !event.currentTarget.contains(event.relatedTarget))event.currentTarget.open=false
    }}
    onKeyDown={event=>{
      if(event.key!=='Escape'||event.nativeEvent.isComposing||!event.currentTarget.open)return
      event.preventDefault()
      event.stopPropagation()
      event.currentTarget.open=false
      event.currentTarget.querySelector('summary')?.focus()
    }}>
    <Popover closeOnEscape={false} keepMounted opened={opened} withinPortal={false} position={end?'top-end':'top-start'}
      width={'min('+(end?288:336)+'px, calc(100vw - 24px))'} withRoles={false}
      onDismiss={()=>{if(target.current)target.current.open=false}}>
      <Popover.Target><summary title={title} aria-label={label}>{trigger}</summary></Popover.Target>
      <Popover.Dropdown className={'pipa-toolbar-popup '+panelClass}>{children}</Popover.Dropdown>
    </Popover>
  </details>
}

// A controlled panel can be open while focus stays on its trigger (loading or preview).
export function usePanelEscape(open:boolean,close:()=>void){
  const button=useRef<HTMLButtonElement>(null)
  useEffect(()=>{
    if(!open)return
    function escape(event:KeyboardEvent){
      if(event.key!=='Escape'||event.isComposing||event.defaultPrevented)return
      if(document.querySelector('[aria-modal=true]'))return
      event.preventDefault()
      event.stopPropagation()
      close()
      button.current?.focus({preventScroll:true})
    }
    document.addEventListener('keydown',escape,true)
    return ()=>document.removeEventListener('keydown',escape,true)
  },[open,close])
  return button
}
