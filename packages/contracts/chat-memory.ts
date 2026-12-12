import {isRewindId} from './chat-rewind'

export type MemoryObject={id:string;kind:'capture'|'image'|'artifact'|'session';bytes:number;date:string;label:string}
export type ChatStorage={
  id:string;title:string;project:string;projectId:string;updated:string
  bytes:number;messageBytes:number;messages:number;objects:MemoryObject[]
  busy:boolean;historyBlock?:string;compact:boolean;tokens?:number;limit?:number
  turnCaptures:number
}
export type MemoryQuota={bytes:number;maxBytes:number;count:number;maxCount:number;maxPerTurn:number}
export type StorageReport={
  kind:'memory.report';time:string;profileBytes:number;freeBytes:number;diskBytes:number
  dbBytes:number;walBytes:number;reusableBytes:number;cacheBytes:number;ramBytes:number;processes:number
  quota:MemoryQuota;chats:ChatStorage[];warnings:string[]
}
export type MemorySelection={mode:'history'|'attachments'|'delete-chat';chatIds:string[];objectIds:string[]}
export type MemoryPlan={
  kind:'memory.plan';token:string;count:number;bytes:number
  rows:{id:string;bytes:number;count:number;skipped?:string}[]
}
export type MemoryResult={
  kind:'memory.result';outcome:'applied'|'stale'|'failed'|'unknown'|'partial'
  bytes:number;rows:{id:string;bytes:number;error?:string}[]
}
export type MemoryRequest=
 |{type:'memory.report'}
 |{type:'memory.preview';selection:MemorySelection}
 |{type:'memory.clear';selection:MemorySelection;token:string}
 |{type:'memory.vacuum'}
 |{type:'memory.quota';conversationId:string}
export type MemoryValue=StorageReport|MemoryPlan|MemoryResult|(MemoryQuota&{turnCaptures:number;lowDisk:boolean})

export function isMemoryRequest(value:unknown):value is MemoryRequest{
  if(!value||typeof value!=='object'||!('type' in value))return false
  const count=Object.keys(value).length
  if(value.type==='memory.report'||value.type==='memory.vacuum')return count===1
  if(value.type==='memory.quota')return count===2&&'conversationId' in value&&isRewindId(value.conversationId)
  if(value.type!=='memory.preview'&&value.type!=='memory.clear')return false
  if(value.type==='memory.clear'?(count!==3||!('token'in value)||!isRewindId(value.token)):count!==2)return false
  if(!('selection'in value)||!value.selection||typeof value.selection!=='object')return false
  const s=value.selection as Partial<MemorySelection>
  const list=(a:unknown,max:number)=>Array.isArray(a)&&a.length>0&&a.length<=max&&a.every(isRewindId)&&new Set(a).size===a.length
  return Object.keys(s).length===3&&list(s.chatIds,1000)&&Array.isArray(s.objectIds)&&
    (s.mode==='delete-chat'?list(s.chatIds,1)&&s.objectIds.length===0:s.mode==='history'?s.objectIds.length===0:s.mode==='attachments'&&list(s.objectIds,10000))
}
