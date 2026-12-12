import {useEffect,useRef,useState} from 'react'
import {useInterfaceLocale} from '../locale-provider'
import {Icon} from './lucide'
export function CopyText({text}:{text:string}){
  const {locale}=useInterfaceLocale()
  const [state,change]=useState<'idle'|'copied'|'failed'>('idle')
  const alive=useRef(true)
  const timer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined)
  useEffect(()=>{alive.current=true;return()=>{alive.current=false;clearTimeout(timer.current)}},[])
  const name=locale==='ru'?'Копировать':'Copy'
  const report=(next:'copied'|'failed')=>{
    if(!alive.current)return
    change(next);clearTimeout(timer.current);timer.current=setTimeout(()=>change('idle'),2300)
  }
  return <button type="button" className="pipa-quiet-action pipa-copy-code" aria-label={name}
    onClick={()=>{void window.piPa.copyMessageText(text).then(ok=>report(ok?'copied':'failed'),()=>report('failed'))}}>
    <Icon name={state==='copied'?'check':'copy'} size={14}/>
    <span aria-live="polite">{state==='copied'?(locale==='ru'?'Скопировано':'Copied'):
      state==='failed'?(locale==='ru'?'Не удалось скопировать':'Could not copy'):name}</span>
  </button>
}
