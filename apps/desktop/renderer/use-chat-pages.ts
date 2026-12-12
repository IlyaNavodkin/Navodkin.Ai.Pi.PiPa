import {useEffect,useMemo,useRef,useState} from 'react'
import type {ConversationModeChange,Turn} from '../../../packages/contracts'
import type {ChatHistoryPage} from '../../../packages/contracts/chat-history-page'

interface State { key:string;turns:Turn[];modes:ConversationModeChange[];before?:string;loading:boolean;error?:true }
const base=(key:string):State=>({key,turns:[],modes:[],loading:true})
const merge=<T,>(a:readonly T[],b:readonly T[],id:(x:T)=>string|number)=>[...new Map([...a,...b].map(x=>[id(x),x])).values()]
export function useChatPages(id:string|undefined,around:string|undefined,live:readonly Turn[],modes:readonly ConversationModeChange[]){
  const key=(id??'')+':'+(around??'')
  const [page,setPage]=useState<State>(()=>base(key))
  const busy=useRef(false)
  const epoch=useRef(0)
  const current=page.key===key?page:base(key)
  useEffect(()=>{
    let active=true
    busy.current=false
    const lease=++epoch.current
    setPage(base(key))
    if(!id)return
    void window.piPa.request({type:'chat.history.page',conversationId:id,...(around?{around}:{})}).then(value=>{
      if(!active||epoch.current!==lease)return
      const result=value as ChatHistoryPage
      if(result.kind!=='chat_history_page'||result.conversationId!==id){setPage({...base(key),loading:false,error:true});return}
      setPage({key,turns:result.turns,modes:result.modeChanges,before:result.before,loading:false})
    },()=>{if(active&&epoch.current===lease)setPage({...base(key),loading:false,error:true})})
    return()=>{active=false}
  },[key,id,around])
  async function older(){
    if(!id||current.loading||busy.current||!current.before)return
    const lease=epoch.current
    busy.current=true;setPage(v=>v.key===key?{...v,loading:true,error:undefined}:v)
    try{
      const result=await window.piPa.request({type:'chat.history.page',conversationId:id,before:current.before}) as ChatHistoryPage
      if(epoch.current!==lease)return
      if(result.kind!=='chat_history_page'||result.conversationId!==id)throw Error('Invalid chat history page.')
      setPage(v=>v.key===key?{key,turns:merge(result.turns,v.turns,x=>x.id),modes:merge(result.modeChanges,v.modes,x=>x.seq),
        before:result.before,loading:false}:v)
    }catch{if(epoch.current===lease)setPage(v=>v.key===key?{...v,loading:false,error:true}:v)}
    finally{if(epoch.current===lease)busy.current=false}
  }
  function remove(ids:readonly string[],cut:number){
    const discarded=new Set(ids)
    epoch.current++;busy.current=false
    setPage(v=>v.key===key?{...v,loading:false,turns:v.turns.filter(t=>!discarded.has(t.id)),modes:v.modes.filter(e=>e.seq<cut)}:v)
  }
  const turns=useMemo(()=>{
    const items=new Map(current.turns.map(turn=>[turn.id,turn]))
    for(const turn of live){
      const prior=items.get(turn.id)
      if(!prior||(turn.feed?.at(-1)?.seq??turn.historySeq??0)>=(prior.feed?.at(-1)?.seq??prior.historySeq??0))items.set(turn.id,turn)
    }
    return [...items.values()].sort((a,b)=>(a.historySeq??0)-(b.historySeq??0))
  },[current.turns,live])
  const unifiedModes=useMemo(()=>merge(current.modes,modes,m=>m.seq),[current.modes,modes])
  return {turns,modes:unifiedModes,loading:Boolean(id)&&current.loading,more:current.before!==undefined,error:current.error,older,remove}
}
