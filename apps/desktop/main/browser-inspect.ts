// Adapted from OpenCode gui-plugins/src/browser/chromium.ts (MIT, THIRD_PARTY_NOTICES.md#opencode-mit).
import type {WebContents,Input,Event} from 'electron'
import {validMarkTarget,validNodePath,type MarkTarget} from '../../../packages/contracts/browser-picker'
import {captureError} from '../../../packages/contracts/capture-status'

const highlightConfig={
  showInfo:true,showStyles:true,showAccessibilityInfo:true,colorFormat:'hex',contrastAlgorithm:'aa',
  contentColor:{r:111,g:168,b:220,a:.66},
  paddingColor:{r:147,g:196,b:125,a:.55},
  borderColor:{r:255,g:229,b:153,a:.66},
  marginColor:{r:246,g:178,b:107,a:.66},
  eventTargetColor:{r:255,g:196,b:196,a:.66},
  shapeColor:{r:96,g:82,b:177,a:.8},
  shapeMarginColor:{r:96,g:82,b:127,a:.6}
}

// Runs in an isolated world. No text, form values, IDs or site scripts enter the selector.
function describe(this:Node){
  const element=this instanceof Element?this:this.parentElement
  if(!element?.isConnected||element.ownerDocument!==document)return null
  const b=element.getBoundingClientRect()
  const coord=(n:number,span:number)=>Math.max(0,Math.min(10000,Math.round(n*10000/span)))
  const x=coord(b.left,innerWidth),y=coord(b.top,innerHeight)
  const box={x,y,width:coord(b.right,innerWidth)-x,height:coord(b.bottom,innerHeight)-y}
  const chain:string[]=[]
  for(let node:Element|null=element;node&&chain.length<20;node=node.parentElement){
    const tag=node.localName.toLowerCase()
    let i=1
    for(let prev=node.previousElementSibling;prev;prev=prev.previousElementSibling)
      if(prev.localName===node.localName)i++
    let duplicate=i>1
    for(let next=node.nextElementSibling;!duplicate&&next;next=next.nextElementSibling)
      duplicate=next.localName===node.localName
    const part=tag+(duplicate?':nth-of-type('+i+')':'')
    if(chain.join(' > ').length+part.length+3>512)break
    chain.unshift(part)
    if(node===document.body)break
  }
  const role=element.matches('[role=combobox],select')?'combobox':
    element.matches('textarea,input:not([type]),input[type=text],input[type=search],[role=textbox]')?'textbox':
    element.matches('a')?'link':element.matches('button,[role=button]')?'button':
    element.matches('h1,h2,h3,h4,h5,h6')?'heading':element.matches('p')?'paragraph':
    element.matches('img,svg')?'image':element.matches('table')?'table':'section'
  return {path:chain.join(' > '),target:{box,role}}
}

export async function inspectElement(contents:WebContents,signal:AbortSignal){
  const cdp=contents.debugger
  const owned=!cdp.isAttached()
  if(owned)cdp.attach()
  let complete!:(id?:number)=>void
  const selection=new Promise<number|undefined>(resolve=>{complete=resolve})
  const cancel=()=>complete()
  const key=(e:Event,input:Input)=>{
    if(input.key==='Escape'&&input.type==='keyDown'){e.preventDefault();cancel()}
  }
  const message=(_:Event,method:string,params:{backendNodeId?:number})=>{
    if(method==='Overlay.inspectNodeRequested')complete(params.backendNodeId)
    if(method==='Overlay.inspectModeCanceled')cancel()
  }
  signal.addEventListener('abort',cancel,{once:true})
  contents.on('before-input-event',key)
  contents.once('destroyed',cancel)
  cdp.on('message',message)
  cdp.once('detach',cancel)
  try{
    await cdp.sendCommand('DOM.enable')
    await cdp.sendCommand('Overlay.enable')
    if(signal.aborted)return
    await cdp.sendCommand('Overlay.setInspectMode',{mode:'searchForNode',highlightConfig})
    const backendNodeId=await selection
    if(!backendNodeId||signal.aborted)return
    await cdp.sendCommand('Overlay.setInspectMode',{mode:'none',highlightConfig})
    await cdp.sendCommand('Overlay.hideHighlight')
    const {frameTree}=await cdp.sendCommand('Page.getFrameTree')
    const {executionContextId}=await cdp.sendCommand('Page.createIsolatedWorld',{
      frameId:frameTree.frame.id,worldName:'Pi Pa selection'
    })
    const {object}=await cdp.sendCommand('DOM.resolveNode',{backendNodeId,executionContextId,objectGroup:'pi-pa-selection'})
    const {result}=await cdp.sendCommand('Runtime.callFunctionOn',{
      objectId:object.objectId,functionDeclaration:describe.toString(),returnByValue:true
    })
    const hit=result?.value as {path:string;target:MarkTarget}|null
    if(!hit||!validNodePath(hit.path)||!validMarkTarget(hit.target))throw captureError('BRW-309')
    return hit
  }catch{
    if(!signal.aborted)throw captureError('BRW-309')
  }finally{
    signal.removeEventListener('abort',cancel)
    contents.off('before-input-event',key)
    contents.off('destroyed',cancel)
    cdp.off('message',message)
    cdp.off('detach',cancel)
    if(!contents.isDestroyed()&&cdp.isAttached()){
      await cdp.sendCommand('Overlay.setInspectMode',{mode:'none',highlightConfig}).catch(()=>{})
      await cdp.sendCommand('Overlay.hideHighlight').catch(()=>{})
      await cdp.sendCommand('Runtime.releaseObjectGroup',{objectGroup:'pi-pa-selection'}).catch(()=>{})
      if(owned&&!contents.isDestroyed()&&cdp.isAttached())cdp.detach()
    }
  }
}
