// Address and shortcut handling adapted from OpenCode gui-plugins/browser/address.ts and keys.ts.
// Copyright (c) 2025 opencode, MIT. See THIRD_PARTY_NOTICES.md#opencode-mit.
export type BrowserShortcut = 'address'|'find'|'history'|'new'|'close'|'restore'|'next'|'previous'|
  'back'|'forward'|'reload'|'zoomIn'|'zoomOut'|'zoomReset'|'mobile'
export type BrowserVisit = {url:string; title:string}
export type BrowserSize = {width:number;height:number}
export type BrowserDevice = 'auto'|'phone'|'tablet'|'desktop'|BrowserSize
export const viewportMin = 160, viewportMax = 4096
export const viewportDimension = (n:number) => Math.min(viewportMax, Math.max(viewportMin, Math.round(n)))
export function isBrowserDevice(value:unknown):value is BrowserDevice {
  if(typeof value==='string')return ['auto','phone','tablet','desktop'].includes(value)
  if(!value||typeof value!=='object'||Object.keys(value).length!==2)return false
  const {width,height}=value as BrowserSize
  return Number.isInteger(width)&&width===viewportDimension(width)&&Number.isInteger(height)&&height===viewportDimension(height)
}
export function deviceDimensions(device:BrowserDevice) {
  return typeof device==='object' ? [device.width,device.height] as const : device==='auto'?undefined:deviceSizes[device]
}
export const deviceSizes = {phone:[390,844],tablet:[768,1024],desktop:[1280,800]} as const
export const zoomSteps = [50,67,75,80,90,100,110,125,150,175,200,250,300]

export function browserShortcut(key:string, code:string, ctrl:boolean, shift:boolean, alt:boolean):BrowserShortcut|undefined {
  if(alt && !ctrl && !shift)return key==='ArrowLeft'?'back':key==='ArrowRight'?'forward':undefined
  if(alt)return
  if(!ctrl)return key==='F5'?'reload':undefined
  const k=/^Key[A-Z]$/.test(code)?code.slice(3).toLowerCase():key.toLowerCase()
  if(k==='tab')return shift?'previous':'next'
  if(k==='t')return shift?'restore':'new'
  if(k==='+'||k==='=')return 'zoomIn'
  if(shift)return k==='m'?'mobile':undefined
  const keys:Record<string,BrowserShortcut>={l:'address',f:'find',h:'history',w:'close',r:'reload','-':'zoomOut','0':'zoomReset'}
  return Object.hasOwn(keys,k)?keys[k]:undefined
}

/** Search is only for human input. The Pi tool still requires a fully qualified URL. */
export function resolveBrowserAddress(raw:string):string|null {
  const text=raw.trim()
  if(!text || text.length>2048 || /[\u0000-\u001f\\]/.test(text))return null
  const value=text.replace(/^\/\//,'')
  const host=value.split(/[/?#]/,1)[0]
  const local=/^(?:localhost|(?:[\w-]+\.)+localhost|127(?:\.\d+){3}|0\.0\.0\.0|\[::1\])(?::\d+)?$/i.test(host)
  let url:string
  if(/^https?:\/\//i.test(value))url=value
  else if(local)url='http://'+value
  else if(/^[a-z][a-z0-9+.-]*:/i.test(value)&&!/^[-\w.]+:\d+$/.test(host))return null
  else if(!/\s/.test(host)&&(/^[^./]+(?:\.[^./]+)+$/.test(host)||/:\d+$/.test(host)||host.startsWith('[')))url='https://'+value
  else if(/^[./]|@/.test(value))return null
  else url='https://www.google.com/search?q='+encodeURIComponent(text)
  try{
    const parsed=new URL(url)
    if(parsed.username||parsed.password||parsed.href.length>2048)return null
    return parsed.href
  }catch{return null}
}

export function projectPage(value:string, projectId?:string):URL|null {
  if(!value.startsWith('pipa-project://')||value.length>2048)return null
  try{
    const url=new URL(value)
    return !url.username&&!url.password&&!url.port&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(url.hostname)&&
      (!projectId||url.hostname===projectId) ? url : null
  }catch{return null}
}
