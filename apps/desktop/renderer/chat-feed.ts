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
      // A migrated running turn may have a late R6 event but no R6 submission timestamp.
      if(!turn.feed.some(event=>event.kind==='prompt'))sortable.push({seq:turn.historySeq??0,turn})
      for(const entry of visibleEvents(turn))sortable.push({seq:entry.seq,turn,entry})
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
    if(current&&'turn' in current&&current.turn.id===turn.id&&current.feed&&current.feed.length<12&&entry){
      current.feed.push(entry)
      if(entry.kind==='prompt')current.showPrompt=true
    }else result.push({key:turn.id+':'+item.seq,turn,showPrompt:!entry||entry.kind==='prompt',
      ...(entry||turn.feed?.length?{feed:entry?[entry]:[]}:{})})
  }
  return result
}
