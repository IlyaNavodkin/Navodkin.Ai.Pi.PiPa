import {isBrowserInputScope,isBrowserTabTarget,type BrowserInputScope} from './browser'
import type {HeadlessFrame} from './browser'
import {isRewindId} from './chat-rewind'

export const MAX_BROWSER_CAPTURE_BYTES=768*1024
export const MAX_CAPTURE_WIDTH=1600
export const MAX_CAPTURE_HEIGHT=1200
/** Small display-only projection for chat history, independent of the PNG storage record. */
export type BrowserCaptureView=Pick<HeadlessFrame,'viewportWidth'|'viewportHeight'|'pageWidth'|'pageHeight'|'clip'>&{
  site:string;mode?:import('./browser').ScreenshotOptions['mode'];background?:boolean
}
export interface BrowserCaptureScope extends BrowserInputScope {turnId:string;id:string}
export interface BrowserCapture extends BrowserCaptureScope {
  mime:'image/png';width:number;height:number;sizeBytes:number;createdAt:string;callKey:string;tabId:string;documentId:string
}
export type BrowserCaptureRead=BrowserCaptureScope&{type:'browser.capture.bytes'}
export interface BrowserCaptureContent {kind:'browser_capture_content';capture:BrowserCapture;base64:string}
export const isCaptureCallKey=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value)
export function isBrowserCaptureScope(value:unknown):value is BrowserCaptureScope {
  return isBrowserInputScope(value)&&'turnId'in value&&isRewindId(value.turnId)&&'id'in value&&isRewindId(value.id)
}
export function isBrowserCaptureRead(value:unknown):value is BrowserCaptureRead {
  return isBrowserCaptureScope(value)&&'type'in value&&value.type==='browser.capture.bytes'&&Object.keys(value).length===5
}
export function isBrowserCapture(value:unknown):value is BrowserCapture {
  if(!isBrowserCaptureScope(value)||!isBrowserTabTarget(value))return false
  const c=value as unknown as BrowserCapture
  return c.mime==='image/png'&&Number.isSafeInteger(c.width)&&c.width>0&&c.width<=MAX_CAPTURE_WIDTH&&
    Number.isSafeInteger(c.height)&&c.height>0&&c.height<=MAX_CAPTURE_HEIGHT&&Number.isSafeInteger(c.sizeBytes)&&c.sizeBytes>0&&
    c.sizeBytes<=MAX_BROWSER_CAPTURE_BYTES&&typeof c.createdAt==='string'&&c.createdAt.length<=32&&Number.isFinite(Date.parse(c.createdAt))&&
    isCaptureCallKey(c.callKey)
}
