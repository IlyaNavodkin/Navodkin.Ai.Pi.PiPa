import type {ConversationModeChange,Turn} from './index'
import {isRewindId} from './chat-rewind'
export const CHAT_PAGE_SIZE=24
export type ChatHistoryRequest=
  |{type:'chat.history.page';conversationId:string;before?:string;around?:string}
  |{type:'chat.history.search';query:string}
export interface ChatHistoryPage {
  kind:'chat_history_page'; conversationId:string; turns:Turn[]; modeChanges:ConversationModeChange[];before?:string;watermark:number
}
export interface ChatHistoryHits {
  kind:'chat_history_hits'; hits:Array<{conversationId:string;turnId:string;kind:'message'|'reply';snippet:string}>
}
export function isChatHistoryRequest(value:unknown):value is ChatHistoryRequest{
  if(!value||typeof value!=='object'||Array.isArray(value))return false
  const x=value as Record<string,unknown>
  if(x.type==='chat.history.search')return Object.keys(x).length===2&&typeof x.query==='string'&&x.query.trim().length>0&&x.query.length<=160
  return x.type==='chat.history.page'&&isRewindId(x.conversationId)&&Object.keys(x).every(k=>['type','conversationId','before','around'].includes(k))&&
    (x.before===undefined||isRewindId(x.before))&&(x.around===undefined||isRewindId(x.around))&&(x.before===undefined||x.around===undefined)
}
