import {useEffect,useState} from 'react'
import {useInterfaceLocale} from './locale-provider'
import type {MemoryQuota} from '../../../packages/contracts/chat-memory'

export function RemovedImage(){
  const {locale}=useInterfaceLocale()
  return <small>{locale==='ru'?'Изображение удалено при очистке чата':'Image removed during chat cleanup'}</small>
}

export function MemoryWarning({id,open,occupancy,turn,captures}:{
  id:string;open:()=>void;occupancy?:number;turn?:string;captures?:number
}){
  const {locale}=useInterfaceLocale(),ru=locale==='ru'
  const [quota,setQuota]=useState<MemoryQuota&{lowDisk:boolean;turnCaptures:number}>()
  useEffect(()=>{
    let active=true
    const read=async()=>{
      try{
        const data=await window.piPa.request({type:'memory.quota',conversationId:id})
        if(active&&'maxPerTurn'in data)setQuota(data)
      }catch{/* Profile diagnostics remain available in Settings. */}
    }
    void read()
    const timer=setInterval(()=>{if(!document.hidden)void read()},30_000)
    return ()=>{active=false;clearInterval(timer)}
  },[id,turn,captures])
  const notes:string[]=[]
  if(quota){
    const q=quota
    if(q.lowDisk)notes.push(ru?'На диске меньше 512 МиБ':'Less than 512 MiB of disk space')
    if(q.count>=q.maxCount*.8)notes.push((ru?'Осталось снимков в профиле · ':'Profile captures left · ')+(q.maxCount-q.count))
    if(q.bytes>=q.maxBytes*.8)notes.push((ru?'Для снимков осталось ':'Capture space left ')+
      ((q.maxBytes-q.bytes)/1048576).toFixed(2)+(ru?' МиБ':' MiB'))
    if(q.turnCaptures>=q.maxPerTurn*.8)notes.push(q.turnCaptures>=q.maxPerTurn?
      (ru?'Лимит снимков за ход исчерпан. Продолжите в следующем сообщении.':'Capture limit reached. Continue in the next turn.'):
      (ru?'Осталось снимков в этом ходе · ':'Captures left this turn · ')+(q.maxPerTurn-q.turnCaptures))
  }
  if(occupancy!==undefined&&occupancy>=80)notes.push((ru?'Контекст модели · ':'Model context · ')+Math.floor(occupancy)+'%')
  if(!notes.length)return null
  return <p className="chat-policy-caption" role="status">{notes.join(' · ')}{' '}
    <button className="pipa-text-button" type="button" onClick={open}>{ru?'Память чата':'Chat storage'}</button>
  </p>
}
