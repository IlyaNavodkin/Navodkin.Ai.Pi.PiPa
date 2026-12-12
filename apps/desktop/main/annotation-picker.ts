import {captureError} from '../../../packages/contracts/capture-status'
/* State/attempt pattern adapted from OpenCode d98c6c183c72d0f9aa66108721b2a27c04936df2
 * packages/gui-plugins/src/browser/picker-machine.ts (MIT; see THIRD_PARTY_NOTICES.md).
 * Pi Pa freezes one viewport per visible owner. This state machine has no Electron imports. */
import {randomUUID} from 'node:crypto'
import type {BrowserAnnotation} from '../../../packages/contracts/browser'
import {maskIntersects,roleOrder,samePick,type PickFrame,type PickScope,type MarkImage,type Selection,type BrowserMark,type PickItem} from '../../../packages/contracts/browser-picker'

const stale=()=>new Error('Вкладка или черновик изменились. Выберите область заново.')
type Pending={attempt:number;scope:PickScope;frame?:PickFrame}
// Users may edit the note and choose image delivery after leaving the picker.
const metadata=(a:BrowserAnnotation)=>JSON.stringify([a.projectId,a.conversationId,a.tabId,a.documentId,a.url,a.title,a.mark])
export class AnnotationPicker{
  private pending?:Pending
  private attempt=0
  private images=new Map<string,{signature:string;frame:MarkImage}>()
  begin(scope:PickScope){
    if(this.pending?.frame||this.images.has(scope.id))throw stale()
    const attempt=++this.attempt
    const {id,projectId,conversationId,tabId,documentId}=scope
    this.pending={attempt,scope:{id,projectId,conversationId,tabId,documentId}}
    return attempt
  }
  finish(attempt:number,frame:PickFrame){
    if(!this.pending||this.pending.attempt!==attempt||!samePick(this.pending.scope,frame)||this.pending.frame)return false
    this.pending.frame=frame;return true
  }
  cancel(scope?:PickScope){
    if(scope&&(!this.pending||!samePick(scope,this.pending.scope)))return false
    this.pending=undefined;this.attempt++;return true
  }
  get currentId(){return this.pending?.frame?.id}
  get frozen(){return !!this.pending?.frame}
  get busy(){return !!this.pending}
  pickMany(scope:PickScope,items:readonly PickItem[]){
    const frame=this.pending?.frame
    if(!frame||!samePick(frame,scope)||!items.length||items.length>4)throw stale()
    // The first mark keeps the attempt id for compatibility. Only Main assigns new ids.
    const annotations=items.map((item,index)=>this.annotation(frame,item,index?randomUUID():frame.id))
    return {annotations,frame}
  }
  pick(scope:PickScope,selection:Selection,note:string){
    const {frame,annotations}=this.pickMany(scope,[{selection,note}])
    return {annotation:annotations[0],frame}
  }
  private annotation(frame:PickFrame,{selection,note}:PickItem,id:string){
    const {projectId,conversationId,tabId,documentId,url,title,capturedAt,width:viewportWidth,height:viewportHeight}=frame
    const identity={id,viewportWidth,viewportHeight,capturedAt}
    const target=selection.kind==='element'?frame.targets[selection.index]:undefined
    if(!target&&selection.kind==='element')throw stale()
    const mark:BrowserMark=selection.kind==='region'?{...identity,kind:'region',box:selection.box}:
      {...identity,kind:'element',role:target!.role,box:target!.box,...(frame.path?{path:frame.path}:{order:roleOrder(frame.targets,selection.index)})}
    if(maskIntersects(mark.box,frame.masks))throw captureError('BRW-314')
    return {projectId,conversationId,tabId,documentId,url,title,note:note.trim(),mark,...(frame.path?{sendImage:true as const}:{})}
  }
  remember(annotation:BrowserAnnotation,image:MarkImage){
    if(!annotation.mark||image.id!==annotation.mark.id)throw stale()
    if(this.images.size>=32)this.images.delete(this.images.keys().next().value!)
    this.images.set(image.id,{signature:metadata(annotation),frame:image})
  }
  frames(annotations:readonly BrowserAnnotation[]){
    return annotations.flatMap(a=>{
      if(!a.mark)return []
      const found=this.images.get(a.mark.id)
      if(!found||found.signature!==metadata(a)||a.quote!==undefined)throw stale()
      return [found.frame]
    })
  }
  clear(){this.cancel();this.images.clear()}
}
