import {configurationNeedsChoice,type Conversation,type PiModel} from '../../../../packages/contracts'
import type {FeedEntry} from '../../../../packages/contracts/chat-feed'

type Tool=Extract<FeedEntry,{kind:'tool'}>
type Child=Extract<FeedEntry,{kind:'child'}>
/** Never infer a model acknowledgement from token history, saved preference or a UI click. */
export function configPhase(chat?:Conversation):'blocked'|'pending'|'confirmed'|'unconfirmed'{
  const next=chat?.config,applied=chat?.appliedConfig
  if(chat?.runtimeBlocked||configurationNeedsChoice(chat?.configState))return 'blocked'
  if(chat?.configState||next&&(!applied||next.version!==applied.version||next.model!==applied.model||
    next.thinking!=='default'&&next.thinking!==applied.thinking))return 'pending'
  return applied?'confirmed':'unconfirmed'
}
export function modelMatches(models:readonly PiModel[],query:string,selected:string){
  const tokens=query.trim().toLowerCase().split(/\s+/u).slice(0,8)
  const matches=models.filter(m=>{
    const value=[m.name,m.id,m.provider,m.thinking?'think reasoning размышление':'',m.vision?'vision':''].join(' ').toLowerCase()
    return tokens.every(q=>value.includes(q))
  })
  if(!query.trim()){
    const current=matches.findIndex(m=>m.id===selected)
    if(current>0)matches.unshift(matches.splice(current,1)[0])
  }
  return matches
}
/** Group only neighbors in a visible chronological segment: never move a result in front of
 * text, another tool, a question, screenshot, mode change, interleaved message or page boundary. */
export function groupNeighbors(events:readonly FeedEntry[]){
  const endByStart=new Map<number,FeedEntry>(),merged=new Set<number>()
  for(let i=1;i<events.length;i++){
    const a=events[i-1],b=events[i]
    if(b.seq<=a.seq)continue
    if(a.kind==='tool'&&a.tool.status==='running'&&b.kind==='tool'&&b.tool.status!=='running'&&a.tool.id===b.tool.id&&a.tool.name===b.tool.name||
       a.kind==='thinking'&&a.stage==='start'&&b.kind==='thinking'&&b.stage==='end'){
      endByStart.set(a.seq,b);merged.add(b.seq)
    }
  }
  return {endByStart,merged}
}
function index(entries:readonly FeedEntry[]){
  const starts=new Map<string,Tool>(),ends=new Map<string,Tool>(),childByKey=new Map<string,Child>(),
    startedChildren=new Set<string>(),nextStep=new Map<number,Tool>()
  let next:Tool|undefined
  for(let i=entries.length-1;i>=0;i--){
    const e=entries[i]
    if(e.kind==='child')childByKey.set(e.callKey,e)
    if(e.kind==='thinking'&&next)nextStep.set(e.seq,next)
    if(e.kind==='tool'){
      if(e.tool.status==='running'){
        starts.set(e.tool.id,e);next=e
        if(e.tool.name==='subagent'&&e.tool.callKey)startedChildren.add(e.tool.callKey)
      }else ends.set(e.tool.id,e)
    }
  }
  return {starts,ends,childByKey,startedChildren,nextStep}
}
// Feed arrays are immutable IPC snapshots. Entries disappear from the cache with their turn.
const views=new WeakMap<readonly FeedEntry[],ReturnType<typeof index>>()
export function timeline(entries:readonly FeedEntry[]){
  const known=views.get(entries)
  if(known)return known
  const facts=index(entries)
  views.set(entries,facts)
  return facts
}
export function matchFile(name:string,path:string,query:string){
  if(!query.trim())return true
  return (path+'/'+name).normalize('NFC').toLowerCase().includes(query.trim().normalize('NFC').toLowerCase())
}
