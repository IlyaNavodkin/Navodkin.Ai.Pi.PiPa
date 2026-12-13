/**
 * Adapted from packages/gui-plugins/src/browser/capture.ts and chromium.ts in
 * anomalyco/opencode d98c6c183c72d0f9aa66108721b2a27c04936df2 (MIT).
 * Copyright (c) 2025 opencode. See THIRD_PARTY_NOTICES.md#opencode-mit.
 * No debugger transport: one frame consumer per WebContents, never a hidden tab.
 */
import type {WebContents} from 'electron'
import {captureError} from '../../../packages/contracts/capture-status'
type Size={width:number;height:number}
type Rect=Size&{x:number;y:number}
type Schedule=(ms:number,run:()=>void)=>()=>void
export const CAPTURE_DEADLINE_MS=2500
const schedule:Schedule=(ms,run)=>{const timer=setTimeout(run,ms);return()=>clearTimeout(timer)}

export function captureCoordinator(begin:()=>void,end:()=>void,after:Schedule=schedule){
  let holders=0
  return async <T>(signal:AbortSignal,redraw:(stop:AbortSignal)=>Promise<T>,limit=CAPTURE_DEADLINE_MS):Promise<T>=>{
    if(signal.aborted)throw captureError('BRW-309')
    const stop=new AbortController(),interrupted=Promise.withResolvers<never>()
    function interrupt(error:Error){interrupted.reject(error);stop.abort()}
    const abort=()=>interrupt(captureError('BRW-309'))
    let held=false
    // A visible view can be occluded. Do not retain frame subscriptions on the fast path.
    const fallback=after(100,()=>{
      try{if(!holders)begin();holders++;held=true}catch{interrupt(captureError('BRW-312'))}
    })
    const timeout=after(limit,()=>interrupt(captureError('BRW-312')))
    signal.addEventListener('abort',abort,{once:true})
    try{return await Promise.race([redraw(stop.signal),interrupted.promise])}
    finally{
      signal.removeEventListener('abort',abort)
      fallback();timeout()
      if(held&&--holders===0)end()
    }
  }
}
const pools=new WeakMap<WebContents,ReturnType<typeof captureCoordinator>>()
export function framesFor(contents:WebContents){
  let pool=pools.get(contents)
  if(!pool){
    pool=captureCoordinator(()=>contents.beginFrameSubscription(true,()=>{}),()=>{
      if(!contents.isDestroyed())contents.endFrameSubscription()
    })
    pools.set(contents,pool)
  }
  return pool
}
export function undrawable(window:{isVisible():boolean;isMinimized():boolean}){
  if(window.isMinimized())return 'minimized'
  if(!window.isVisible())return 'hidden'
}
export function captureScale(image:Size,maxWidth=1200,maxHeight=900){
  const {width,height}=image
  if(!Number.isSafeInteger(width)||!Number.isSafeInteger(height)||Math.min(width,height)<1)throw captureError('BRW-312')
  if(width*height>16_000_000||Math.max(width,height)>16384)throw captureError('BRW-315')
  return Math.min(1,maxWidth/width,maxHeight/height)
}
/** Outward-rounded, clipped native pixels. Use actual bitmap width AND height on fractional DPI. */
export function cropPixels(clip:Rect,image:Size,view:Size){
  if(view.width<=0||view.height<=0||clip.width<=0||clip.height<=0)return
  const sx=image.width/view.width,sy=image.height/view.height
  const x=Math.max(0,Math.floor(clip.x*sx)),y=Math.max(0,Math.floor(clip.y*sy))
  const right=Math.min(image.width,Math.ceil((clip.x+clip.width)*sx))
  const bottom=Math.min(image.height,Math.ceil((clip.y+clip.height)*sy))
  if(right>x&&bottom>y)return {x,y,width:right-x,height:bottom-y}
}
export function pngFits(png:Buffer,maxBytes:number){
  if(png.length<24||png.length>maxBytes)return false
  const width=png.readUInt32BE(16),height=png.readUInt32BE(20)
  return width>0&&height>0&&width<=1600&&height<=1200
}
