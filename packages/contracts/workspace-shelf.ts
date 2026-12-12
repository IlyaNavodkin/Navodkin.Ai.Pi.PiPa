import { isRewindId } from './chat-rewind';

export type ShelfKind='chat'|'run';
export type ShelfAction='pin'|'unpin'|'archive'|'restore';
export type ShelfRequest={type:'workspace.shelf.list'}|{type:'workspace.shelf.change';projectId:string;id:string;kind:ShelfKind;action:ShelfAction};
export interface ShelfEntry {
  id:string;projectId:string;kind:ShelfKind;title:string;pinned:boolean;archived:boolean;updatedAt?:string;
}
export interface ShelfSnapshot {kind:'workspace_shelf';entries:ShelfEntry[]}
export function isShelfRequest(value:unknown):value is ShelfRequest{
  if(!value||typeof value!=='object'||Array.isArray(value))return false;
  const r=value as Record<string,unknown>;
  return r.type==='workspace.shelf.list'?Object.keys(r).length===1:r.type==='workspace.shelf.change'&&Object.keys(r).length===5&&
    isRewindId(r.projectId)&&isRewindId(r.id)&&(r.kind==='chat'||r.kind==='run')&&
    (r.action==='pin'||r.action==='unpin'||r.action==='archive'||r.action==='restore');
}
