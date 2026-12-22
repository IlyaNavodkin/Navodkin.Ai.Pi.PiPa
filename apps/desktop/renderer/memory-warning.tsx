import {useEffect,useState} from 'react'
import {useInterfaceLocale} from './locale-provider'

export function RemovedImage(){
  const {locale}=useInterfaceLocale()
  return <small>{locale==='ru'?'Изображение удалено при очистке чата':'Image removed during chat cleanup'}</small>
}

export function MemoryWarning({open,occupancy,turn,captures}:{
  open:()=>void;occupancy?:number;turn?:string;captures?:number
}){
  const {locale}=useInterfaceLocale(),ru=locale==='ru'
  const [lowDisk,setLowDisk]=useState(false)
  useEffect(()=>{
    let active=true
    const read=async()=>{
      try{
        const data=await window.piPa.request({type:'memory.disk'})
        if(active&&'kind'in data&&data.kind==='memory.disk')setLowDisk(data.lowDisk)
      }catch{/* Profile diagnostics remain available in Settings. */}
    }
    void read()
    const timer=setInterval(()=>{if(!document.hidden)void read()},30_000)
    return ()=>{active=false;clearInterval(timer)}
  },[turn,captures])
  const notes:string[]=[]
  if(lowDisk)notes.push(ru?'На диске меньше 512 МиБ':'Less than 512 MiB of disk space')
  if(occupancy!==undefined&&occupancy>=80)notes.push((ru?'Контекст модели · ':'Model context · ')+Math.floor(occupancy)+'%')
  if(!notes.length)return null
  return <p className="chat-policy-caption" role="status">{notes.join(' · ')}{' '}
    <button className="pipa-text-button" type="button" onClick={open}>{ru?'Память чата':'Chat storage'}</button>
  </p>
}
