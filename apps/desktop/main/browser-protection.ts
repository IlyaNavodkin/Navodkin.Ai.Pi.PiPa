import type {BrowserBounds} from '../../../packages/contracts/browser'
import {validBox} from '../../../packages/contracts/browser-picker'
import {captureError} from '../../../packages/contracts/capture-status'
import {captureScale,cropPixels} from './opencode-capture'

export type MaskPlan={width:number;height:number;scrollX:number;scrollY:number;masks:BrowserBounds[]}
type Probe=MaskPlan|{deny:'auth'|'unstable'|'hidden'}
/** User-origin CSS, fixed by the host. Do not remove/navigate/reload nodes or alter layout.
 * The insertion key is released in finally. Repeated geometry checks and native pixel masks
 * remain mandatory; neither depends on reading content or addresses inside frames. */
export const maskCss=`iframe,frame,embed,object,fencedframe,input[type=password i],input[autocomplete*=password i],input[autocomplete*=one-time-code i]{
  opacity:0!important;transition:none!important;animation:none!important;filter:none!important;box-shadow:none!important;
}`
/** This very function also runs in the local browser component test. No raw fields leave it. */
export function inspectProtectedDocument(requireShield:boolean,clip?:BrowserBounds):Probe{
  const width=clip?.width??innerWidth,height=clip?.height??innerHeight
  if(!width||!height||(!clip&&document.visibilityState!=='visible')||!document.body)return {deny:'hidden'}
  const result:MaskPlan={width,height,scrollX,scrollY,masks:[]}
  const roots:(Document|ShadowRoot)[]=[document]
  let visited=0
  for(let i=0;i<roots.length;i++){
    const root=roots[i],nodes=root.querySelectorAll('*')
    if((visited+=nodes.length)>40000)return {deny:'unstable'}
    for(const node of nodes){
      if(node.shadowRoot)roots.push(node.shadowRoot)
      const tag=node.localName
      if(tag!=='iframe'&&tag!=='frame'&&tag!=='fencedframe'&&tag!=='embed'&&tag!=='object'&&tag!=='input'&&tag!=='textarea')continue
      const box=node.getBoundingClientRect()
      const rect=clip?new DOMRect(box.x+scrollX-clip.x,box.y+scrollY-clip.y,box.width,box.height):box
      if(!rect.width||!rect.height||rect.right<=0||rect.bottom<=0||rect.left>=width||rect.top>=height)continue
      const style=getComputedStyle(node)
      if(style.visibility==='hidden'||style.visibility==='collapse'||style.display==='none')continue
      if(tag==='input'||tag==='textarea'){
        const hint=[node.getAttribute('type'),node.getAttribute('autocomplete'),node.id,node.getAttribute('name'),
          node.getAttribute('aria-label'),node.getAttribute('placeholder')].join(' ')
        if(/password|passcode|passkey|webauthn|one[-_ ]?time|cc-(?:number|csc)|otp[-_ ]?(?:code|input)|(?:sms|auth)[-_ ]?code|(?:^|[^a-z])(?:otp|pin|mfa|2fa|cvv|cvc|passwd)(?:$|[^a-z])|verification[-_ ]?code|security[-_ ]?code|парол|одноразов|код подтверждени/iu.test(hint))return {deny:'auth'}
        continue
      }
      if(requireShield&&style.opacity!=='0'||result.masks.length>=64)return {deny:'unstable'}
      // Paint a conservative border. Frame pixels never become a clickable target.
      const x=Math.max(0,Math.floor((rect.left-3)*10000/width))
      const y=Math.max(0,Math.floor((rect.top-3)*10000/height))
      const right=Math.min(10000,Math.ceil((rect.right+3)*10000/width))
      const bottom=Math.min(10000,Math.ceil((rect.bottom+3)*10000/height))
      result.masks.push({x,y,width:right-x,height:bottom-y})
    }
  }
  return result
}
export function protectionCode(shield:boolean,waitForPaint=false,clip?:BrowserBounds){
  const probe=`(${inspectProtectedDocument.toString()})(${shield?'true':'false'},${JSON.stringify(clip)})`
  return waitForPaint?`new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done(${probe}))))`:probe
}
export function checkedPlan(raw:unknown):MaskPlan{
  if(!raw||typeof raw!=='object'||Array.isArray(raw))throw captureError('BRW-313')
  if('deny'in raw)throw captureError(raw.deny==='auth'?'BRW-306':raw.deny==='hidden'?'BRW-307':'BRW-313')
  const p=raw as MaskPlan
  if(Object.keys(p).length!==5||![p.width,p.height].every(n=>Number.isSafeInteger(n)&&n>0&&n<=65536)||
    !Number.isFinite(p.scrollX)||!Number.isFinite(p.scrollY)||!Array.isArray(p.masks)||p.masks.length>64||!p.masks.every(validBox))throw captureError('BRW-313')
  return p
}
export function confirmPlan(before:MaskPlan,after:MaskPlan){
  if(before.width!==after.width||before.height!==after.height||before.scrollX!==after.scrollX||before.scrollY!==after.scrollY||
     JSON.stringify(before.masks)!==JSON.stringify(after.masks))throw captureError('BRW-313')
}
export function redactBitmap(bytes:Buffer,frame:{width:number;height:number},masks:readonly BrowserBounds[]){
  captureScale(frame)
  if(bytes.length!==frame.width*frame.height*4)throw captureError('BRW-313')
  const data=Buffer.from(bytes),opaque=Buffer.from([92,92,92,255])
  for(const area of masks){
    if(!validBox(area))throw captureError('BRW-313')
    const box=cropPixels(area,frame,{width:10000,height:10000})
    if(!box)throw captureError('BRW-313')
    // Opaque neutral fill is identical for RGBA/BGRA. Mask before any resampling.
    for(let y=box.y;y<box.y+box.height;y++){
      const left=(y*frame.width+box.x)*4
      data.fill(opaque,left,left+4*box.width)
    }
  }
  return data
}
