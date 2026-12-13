import {visibleEvents} from './ui/execution-overview'
import type {FeedEntry} from '../../../packages/contracts/chat-feed'
import type {ConversationModeChange,Turn} from '../../../packages/contracts'

export type PresentedTurn={turn:Turn;key:string;showPrompt:boolean;feed?:FeedEntry[]}
export type FeedHistoryEntry=PresentedTurn|{change:ConversationModeChange}

/** Interleave confirmed events even when a queued message or user steering interrupts an active reply. */
export function presentChatFeed(turns:readonly Turn[],changes:readonly ConversationModeChange[]=[]):FeedHistoryEntry[]{
  const sortable:Array<{seq:number;turn?:Turn;entry?:FeedEntry;change?:ConversationModeChange}>=[]
  for(const turn of turns){
    if(turn.feed?.length){
      // A migrated turn can have later events without a recorded prompt.
      if(!turn.feed.some(event=>event.kind==='prompt'))sortable.push({seq:turn.historySeq??0,turn})
      for(const entry of visibleEvents(turn)){
        // An ordinary queued prompt enters history when it starts, in dispatch order.
        const seq=entry.kind==='prompt'&&!turn.inputMode&&turn.mode?turn.historySeq??entry.seq:entry.seq
        sortable.push({seq,turn,entry})
      }
    }else sortable.push({seq:turn.historySeq??0,turn})
  }
  for(const change of changes)sortable.push({seq:change.seq,change})
  sortable.sort((a,b)=>a.seq-b.seq)
  const result:FeedHistoryEntry[]=[]
  const observed=new Set<number>()
  for(const item of sortable){
    if(item.change){result.push({change:item.change});continue}
    const {turn,entry}=item
    if(!turn)continue
    if(entry){if(observed.has(entry.seq))continue;observed.add(entry.seq)}
    const current=result.at(-1)
    // Older databases may have one range per token when sibling agents streamed concurrently.
    if(current && 'turn' in current && current.turn.id===turn.id && current.feed && entry?.kind==='text'){
      const last=current.feed.at(-1)
      if(last?.kind==='text' && last.end===entry.start){
        current.feed[current.feed.length-1]={...last,end:entry.end}
        continue
      }
    }
    if(current&&'turn' in current&&current.turn.id===turn.id&&current.feed&&current.feed.length<12&&entry){
      current.feed.push(entry)
      if(entry.kind==='prompt')current.showPrompt=true
    }else result.push({key:turn.id+':'+item.seq,turn,showPrompt:!entry||entry.kind==='prompt',
      ...(entry||turn.feed?.length?{feed:entry?[entry]:[]}:{})})
  }
  return result
}
