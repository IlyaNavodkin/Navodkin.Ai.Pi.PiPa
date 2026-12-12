import type {Conversation} from '../../../../packages/contracts'
import type {ShelfEntry,ShelfKind} from '../../../../packages/contracts/workspace-shelf'
export function shelfKey(kind:ShelfKind,id:string){return kind+':'+id}
export function sessionOrder<T extends {id:string;projectId:string}>(values:readonly T[],projectId:string,
  kind:ShelfKind,meta:ReadonlyMap<string,ShelfEntry>,updated:(row:T)=>string|undefined):T[]{
  return values.filter(row=>row.projectId===projectId&&!meta.get(shelfKey(kind,row.id))?.archived).sort((a,b)=>{
    const ma=meta.get(shelfKey(kind,a.id)),mb=meta.get(shelfKey(kind,b.id))
    return Number(mb?.pinned??false)-Number(ma?.pinned??false) ||
      (mb?.updatedAt??updated(b)??'').localeCompare(ma?.updatedAt??updated(a)??'')
  })
}
// The session menu and project tree expose the same set, including the active child.
export function projectChatRows(chats:readonly Conversation[],projectId:string,meta:ReadonlyMap<string,ShelfEntry>,selected?:string) {
  return sessionOrder(chats,projectId,'chat',meta,()=>undefined)
    .filter(chat=>!chat.managedWorkflowRunId&&!chat.managedSubagentId||chat.id===selected)
}
export function ageLabel(time:string|undefined,locale:'ru'|'en',now=Date.now()):string{
  if(!time)return ''
  const date=Date.parse(time)
  if(!Number.isFinite(date))return ''
  const minutes=Math.floor((now-date)/60000)
  if(minutes<1)return locale==='ru'?'сейчас':'now'
  const [value,unit]=minutes<60?[minutes,locale==='ru'?'м':'m']:minutes<1440?[Math.floor(minutes/60),locale==='ru'?'ч':'h']:
    [Math.floor(minutes/1440),locale==='ru'?'д':'d']
  return value+unit
}
