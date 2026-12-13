import {useId,type ReactNode} from 'react'
import {Icon} from './lucide'
import './surfaces.css'

export function Surface({kicker,title,action,children,busy}:{kicker:string;title:string;action?:ReactNode;children:ReactNode;busy?:boolean}){
  const id=useId()
  return <section className="pp-surface" aria-labelledby={id} aria-busy={busy} tabIndex={0}>
    <div className="pp-canvas"><header className="pp-heading"><div><small>{kicker}</small><h1 id={id}>{title}</h1></div>{action}</header>{children}</div>
  </section>
}
export function Segment<T extends string>({label,choices,value,onChange}:{label:string;choices:readonly (readonly [T,string])[];value:T;onChange:(value:T)=>void}){
  return <div className="pp-segment" role="group" aria-label={label}>{choices.map(([key,text])=>
    <button type="button" key={key} aria-pressed={value===key} onClick={()=>onChange(key)}>{text}</button>)}</div>
}
export function Panel({title,action,children}:{title:string;action?:ReactNode;children:ReactNode}){
  const id=useId()
  return <section className="pp-panel" aria-labelledby={id}><header className="pp-heading"><h2 id={id}>{title}</h2>{action}</header>{children}</section>
}
export function Refresh({label,onClick,busy}:{label:string;onClick:()=>void;busy:boolean}){
  return <button className="pp-button" type="button" disabled={busy} onClick={onClick} title={label}>
    <Icon name="refresh" size={15}/>{label}
  </button>
}

export function DisclosureChevron(){
  return <span aria-hidden="true" className="pp-disclosure-chevron"><Icon name="chevron-right" size={15}/></span>
}

export function Disclosure({label,children,className='',open,onToggle}:{label:ReactNode;children:ReactNode;className?:string;open?:boolean;onToggle?:React.ToggleEventHandler<HTMLDetailsElement>}){
  return <details className={'pp-disclosure '+className} open={open} onToggle={onToggle}>
    <summary><DisclosureChevron/><span>{label}</span></summary>
    {children}
  </details>
}
