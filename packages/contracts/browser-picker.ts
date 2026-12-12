import {isRewindId} from './chat-rewind'
import type {BrowserAnnotation,BrowserBounds,BrowserInputScope,BrowserTabTarget} from './browser'

/** Coordinates are basis points of the frozen viewport, independent of DPI, zoom and dock width. */
export const pickerSpan=10_000
export const maxMarkBytes=128*1024
export const roles=['link','button','heading','image','paragraph','section','table','textbox','combobox'] as const
export type ElementRole=typeof roles[number]
export type MarkTarget={box:BrowserBounds;role:ElementRole}
export type Selection=({kind:'region';box:BrowserBounds}|{kind:'element';index:number})
export type RoleOrder={ordinal:number;total:number}
export type BrowserMark={id:string;box:BrowserBounds;viewportWidth:number;viewportHeight:number;capturedAt:string}
  &({kind:'region'}|{kind:'element';role:ElementRole;order?:RoleOrder;path?:string})
export type PickScope=BrowserInputScope&BrowserTabTarget&{id:string}
export type PickItem={note:string;selection:Selection}
export type PickCommand=PickScope&({type:'begin'}|{type:'inspect'}|{type:'cancel'}|({type:'attach'}&PickItem)|{type:'attachMany';items:PickItem[]})
export type PickFrame=PickScope&{kind:'frame';path?:string;url:string;title:string;width:number;height:number;capturedAt:string;targets:MarkTarget[];masks?:BrowserBounds[];bytes:Uint8Array}
export type AttachedItem={annotation:BrowserAnnotation;bytes:Uint8Array}
export type PickReply=PickFrame|({kind:'attached'}&AttachedItem)|{kind:'attachedMany';items:AttachedItem[]}|{kind:'cancelled'}
export type MarkImage={id:string;width:number;height:number;base64:string}
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v)
const num=(v:unknown,min:number,max:number):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=min&&v<=max
export function validBox(value:unknown):value is BrowserBounds{
  return object(value)&&Object.keys(value).length===4&&num(value.x,0,pickerSpan-1)&&num(value.y,0,pickerSpan-1)&&
    num(value.width,1,pickerSpan-value.x)&&num(value.height,1,pickerSpan-value.y)
}
export function validMarkTarget(v:unknown):v is MarkTarget{
  return object(v)&&Object.keys(v).length===2&&validBox(v.box)&&roles.some(role=>role===v.role)
}
export function validNodePath(value:unknown):value is string{
  return typeof value==='string'&&value.length<=512&&value.split(' > ').every(
    part=>/^[a-z][a-z0-9-]*(?:\:nth-of-type\([1-9]\d*\))?$/.test(part))
}
export function isBrowserMark(v:unknown):v is BrowserMark{
  return object(v)&&isRewindId(v.id)&&validBox(v.box)&&num(v.viewportWidth,1,1600)&&num(v.viewportHeight,1,1200)&&
    typeof v.capturedAt==='string'&&v.capturedAt.length===24&&Number.isFinite(Date.parse(v.capturedAt))&&
    ((v.kind==='region'&&Object.keys(v).length===6)||(v.kind==='element'&&roles.some(role=>role===v.role)&&
      (v.order===undefined&&v.path===undefined&&Object.keys(v).length===7||
       Object.keys(v).length===8&&validNodePath(v.path)&&v.order===undefined||
       Object.keys(v).length===8&&object(v.order)&&Object.keys(v.order).length===2&&
        num(v.order.total,1,72)&&num(v.order.ordinal,1,v.order.total))))
}
function validItem(v:Record<string,unknown>,maxNote:number){
  const s=v.selection
  return typeof v.note==='string'&&v.note.length<=maxNote&&(v.note===''||!!v.note.trim())&&!v.note.includes('\0')
    &&object(s)&&Object.keys(s).length===2&&(s.kind==='region'?validBox(s.box):s.kind==='element'&&num(s.index,0,71))
}
export function validPick(v:unknown,maxNote:number):v is PickCommand{
  if(!object(v)||!isRewindId(v.id)||!isRewindId(v.tabId)||!isRewindId(v.documentId)||!isRewindId(v.projectId)||!isRewindId(v.conversationId))return false
  if(v.type==='cancel'||v.type==='begin'||v.type==='inspect')return Object.keys(v).length===6
  if(v.type==='attachMany'){
    const items=v.items
    return Object.keys(v).length===7&&Array.isArray(items)&&items.length>=1&&items.length<=4&&
      Object.keys(items).length===items.length&&Array.from(items).every(item=>object(item)&&Object.keys(item).length===2&&validItem(item,maxNote))
  }
  return v.type==='attach'&&Object.keys(v).length===8&&validItem(v,maxNote)
}
export function validMarkImage(v:unknown):v is MarkImage{
  return object(v)&&Object.keys(v).length===4&&isRewindId(v.id)&&num(v.width,1,512)&&num(v.height,1,384)&&
    typeof v.base64==='string'&&v.base64.length>0&&v.base64.length<=4*Math.ceil(maxMarkBytes/3)&&v.base64.length*3/4-(v.base64.endsWith('==')?2:v.base64.endsWith('=')?1:0)<=maxMarkBytes
}
export function samePick(a:PickScope,b:PickScope){
  return a.id===b.id&&a.projectId===b.projectId&&a.conversationId===b.conversationId&&a.tabId===b.tabId&&a.documentId===b.documentId
}
export function hitTarget(targets:MarkTarget[],x:number,y:number){
  let choice=-1,area=Infinity
  targets.forEach(({box:b},i)=>{
    const size=b.width*b.height
    if(x>=b.x&&x<b.x+b.width&&y>=b.y&&y<b.y+b.height&&size<area){choice=i;area=size}
  })
  return choice
}
export function cropBounds(box:BrowserBounds,width:number,height:number):BrowserBounds{
  if(!validBox(box)||!num(width,1,16384)||!num(height,1,16384))throw Error('Invalid frame')
  const x=Math.floor(box.x*width/pickerSpan),y=Math.floor(box.y*height/pickerSpan)
  return {x,y,width:Math.ceil((box.x+box.width)*width/pickerSpan)-x,height:Math.ceil((box.y+box.height)*height/pickerSpan)-y}
}

/** Geometry in basis points. A protected edge is exclusive at the far boundary. */
export function overlap(a:BrowserBounds,b:BrowserBounds){
  return a.x<b.x+b.width&&b.x<a.x+a.width&&a.y<b.y+b.height&&b.y<a.y+a.height
}
export function maskIntersects(box:BrowserBounds,masks:readonly BrowserBounds[]=[]){
  return masks.some(m=>overlap(box,m))
}
export function touchesMask(points:readonly {x:number;y:number}[],width:number,height:number,masks:readonly BrowserBounds[]){
  if(!masks.length)return false
  if(width<1||height<1||!points.length)return true
  return points.some((p,i)=>{
    const from=points[i-1]??p
    const x=Math.floor(Math.min(p.x,from.x)*10000/width),y=Math.floor(Math.min(p.y,from.y)*10000/height)
    return maskIntersects({x,y,width:Math.ceil((Math.max(p.x,from.x)+1)*10000/width)-x,
      height:Math.ceil((Math.max(p.y,from.y)+1)*10000/height)-y},masks)
  })
}

/** Relative to selectable targets of the SAME ROLE in this frozen viewport; not a CSS selector. */
export function roleOrder(targets:readonly MarkTarget[],index:number):RoleOrder{
  const target=targets[index]
  if(!target)throw Error('Missing target')
  let ordinal=0,total=0
  targets.forEach((current,i)=>{if(current.role===target.role){total++;if(i<=index)ordinal++}})
  return {ordinal,total}
}
