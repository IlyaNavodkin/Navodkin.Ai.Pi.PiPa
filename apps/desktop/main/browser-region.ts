import {nativeImage,type WebContents} from 'electron'
import {randomUUID} from 'node:crypto'
import type {BrowserBounds,HeadlessFrame,HeadlessRequest,ScreenshotOptions,BrowserScreenshotObservation} from '../../../packages/contracts/browser'
import {MAX_BROWSER_CAPTURE_BYTES,MAX_CAPTURE_WIDTH,MAX_CAPTURE_HEIGHT} from '../../../packages/contracts/browser-capture'
import {captureError} from '../../../packages/contracts/capture-status'
import {BROWSER_WORLD,browserDocumentCode} from './browser-document'
import {checkedPlan,confirmPlan,maskCss,protectionCode,redactBitmap} from './browser-protection'
import {pngFits} from './opencode-capture'

type Metrics=Pick<HeadlessFrame,'viewportWidth'|'viewportHeight'|'pageWidth'|'pageHeight'>

// Executed only in the isolated world. No input values or executable code from tool arguments.
function describeRegion(clip:BrowserBounds){
  const elements:HeadlessFrame['elements']=[]
  const nodes=document.querySelectorAll('h1,h2,h3,h4,p,a,button,input,textarea,select,label,img,[role],[aria-label]')
  for(const node of nodes){
    const rect=node.getBoundingClientRect()
    const x=Math.floor(rect.x+scrollX),y=Math.floor(rect.y+scrollY)
    if(!rect.width||!rect.height||x>=clip.x+clip.width||y>=clip.y+clip.height||
      x+rect.width<=clip.x||y+rect.height<=clip.y||node.closest('[aria-hidden=true]')||
      getComputedStyle(node).visibility==='hidden')continue
    const name=(node.getAttribute('aria-label')||node.getAttribute('alt')||
      (node.matches('input,textarea,select')?node.getAttribute('placeholder'):node.textContent)||'').trim().slice(0,160)
    elements.push({role:(node.getAttribute('role')||node.localName).slice(0,40),name,
      x,y,width:Math.ceil(rect.width),height:Math.ceil(rect.height)})
    if(elements.length>=60)break
  }
  return elements
}

export function clipRegion(metrics:Metrics,request:{x?:number;y?:number;width?:number;height?:number}){
  const {x=0,y=0,width=Math.min(1600,metrics.viewportWidth),height=Math.min(1200,metrics.viewportHeight)}=request
  const w=Math.min(width,metrics.pageWidth-x),h=Math.min(height,metrics.pageHeight-y)
  if(w<=0||h<=0)throw captureError('BRW-318')
  return {clip:{x,y,width:w,height:h},...(x+w<metrics.pageWidth?{nextX:x+w}:{}),...(y+h<metrics.pageHeight?{nextY:y+h}:{})}
}


function dimensions(){
  const root=document.scrollingElement??document.documentElement
  return {viewportWidth:innerWidth,viewportHeight:innerHeight,
    pageWidth:Math.max(innerWidth,root.scrollWidth),pageHeight:Math.max(innerHeight,root.scrollHeight),
    x:Math.max(0,Math.round(scrollX)),y:Math.max(0,Math.round(scrollY)),ratio:devicePixelRatio}
}

// Only the selector string comes from the tool. A selector must identify one rendered node.
function locate(selector:string){
  try{
    const nodes=document.querySelectorAll(selector)
    if(!nodes.length)return
    let visible:Element|undefined
    for(const node of nodes){
      if(!node.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}))continue
      const box=node.getBoundingClientRect()
      if(!box.width||!box.height)continue
      if(visible)return 'ambiguous'
      visible=node
    }
    if(!visible)return 'hidden'
    const box=visible.getBoundingClientRect()
    return {x:box.x+scrollX,y:box.y+scrollY,width:box.width,height:box.height}
  }catch{return}
}

const run=(wc:WebContents,code:string)=>wc.executeJavaScriptInIsolatedWorld(BROWSER_WORLD,[{code}])
const measure=(wc:WebContents):Promise<ReturnType<typeof dimensions>>=>run(wc,'('+dimensions.toString()+')()')
const describe=(wc:WebContents,clip:BrowserBounds):Promise<HeadlessFrame['elements']>=>
  run(wc,'('+describeRegion.toString()+')('+JSON.stringify(clip)+')')

export async function visibleFrame(wc:WebContents,vision:boolean){
  const {x,y,ratio:_,...metrics}=await measure(wc)
  const clip={x,y,width:metrics.viewportWidth,height:metrics.viewportHeight}
  return {...metrics,clip,mode:'viewport' as const,background:false,elements:await describe(wc,clip),
    delivery:vision?'model' as const:'text-only' as const}
}

async function elementBounds(wc:WebContents,options:Extract<ScreenshotOptions,{mode:'element'}>,background:boolean){
  const code='selector' in options?'('+locate.toString()+')('+JSON.stringify(options.selector)+')':
    browserDocumentCode({kind:'bounds',snapshotId:options.snapshotId,ref:options.ref,...(background&&{offscreen:true})})
  const box=await run(wc,code)
  if(box==='ambiguous')throw captureError('BRW-322')
  if(box==='hidden')throw captureError('BRW-325')
  if(box==='stale_ref')throw captureError('BRW-323')
  if(!box||![box.x,box.y,box.width,box.height].every(Number.isFinite)||box.width<=0||box.height<=0)throw captureError('BRW-319')
  const x=Math.max(0,Math.floor(box.x)),y=Math.max(0,Math.floor(box.y))
  return {x,y,width:Math.ceil(box.x+box.width)-x,height:Math.ceil(box.y+box.height)-y}
}

// Use Chromium's document coordinates without scrolling the page or changing its viewport.
export async function captureRegion(wc:WebContents,options:ScreenshotOptions|HeadlessRequest,background:boolean,
  current:()=>boolean,owner:{tabId:string;documentId:string;url:string;title:string}):Promise<BrowserScreenshotObservation>{
  const assertCurrent=()=>{if(wc.isDestroyed()||!current())throw captureError('BRW-309')}
  assertCurrent()
  const cdp=wc.debugger,attach=!cdp.isAttached(),paint=background&&!wc.isPainting()
  let sheet:string|undefined
  try{
    if(attach)cdp.attach()
    if(paint)wc.startPainting()
    const initial=await measure(wc)
    const {x,y,ratio,...metrics}=initial
    const {pageWidth,pageHeight,viewportWidth,viewportHeight}=metrics
    const selection='mode' in options?options:undefined
    const region=selection?{clip:selection.mode==='full'?{x:0,y:0,width:pageWidth,height:pageHeight}:
      selection.mode==='element'?await elementBounds(wc,selection,background):
      selection.mode==='region'?selection.clip:{x,y,width:viewportWidth,height:viewportHeight}}:
      clipRegion(metrics,options as HeadlessRequest)
    const {clip}=region
    if(clip.width<1||clip.height<1||clip.x+clip.width>pageWidth||clip.y+clip.height>pageHeight)throw captureError('BRW-318')
    if(Math.max(clip.width,clip.height)>65536)throw captureError('BRW-315')
    const factor=Math.min(1,MAX_CAPTURE_WIDTH/clip.width,MAX_CAPTURE_HEIGHT/clip.height)
    if(Math.min(clip.width,clip.height)*factor<1)throw captureError('BRW-315')
    assertCurrent()
    sheet=await wc.insertCSS(maskCss,{cssOrigin:'user'})
    const before=checkedPlan(await run(wc,protectionCode(true,true,clip)))
    const elements=await describe(wc,clip)
    assertCurrent()
    const {data}=await cdp.sendCommand('Page.captureScreenshot',{
      format:'png',fromSurface:true,captureBeyondViewport:true,clip:{...clip,scale:factor/ratio}
    })
    confirmPlan(before,checkedPlan(await run(wc,protectionCode(true,false,clip))))
    if(JSON.stringify(initial)!==JSON.stringify(await measure(wc)))throw captureError('BRW-313')
    if(selection?.mode==='element'&&JSON.stringify(clip)!==JSON.stringify(await elementBounds(wc,selection,background)))throw captureError('BRW-324')
    assertCurrent()
    let image=nativeImage.createFromBuffer(Buffer.from(data,'base64'))
    const size=image.getSize(1)
    if(image.isEmpty()||Math.abs(size.width-clip.width*factor)>1||Math.abs(size.height-clip.height*factor)>1)throw captureError('BRW-313')
    if(before.masks.length)image=nativeImage.createFromBitmap(redactBitmap(image.toBitmap({scaleFactor:1}),size,before.masks),size)
    let png=image.toPNG()
    for(let i=0;i<6&&!pngFits(png,MAX_BROWSER_CAPTURE_BYTES);i++){
      image=image.resize({width:Math.max(1,Math.floor(image.getSize().width*.75))})
      png=image.toPNG()
    }
    if(!pngFits(png,MAX_BROWSER_CAPTURE_BYTES))throw captureError('BRW-315')
    const info={...metrics,...region,elements,delivery:options.vision?'model' as const:'text-only' as const}
    return {kind:'screenshot',...owner,screenshotId:randomUUID(),
      width:png.readUInt32BE(16),height:png.readUInt32BE(20),imageBase64:png.toString('base64'),
      ...(before.masks.length?{maskedRegions:before.masks.length}:{}),
      ...(selection?{frame:{...info,mode:selection.mode,background}}:{headless:{...info,pageId:owner.tabId}})}
  }finally{
    if(!wc.isDestroyed()&&sheet)await wc.removeInsertedCSS(sheet).catch(()=>undefined)
    if(!wc.isDestroyed()&&paint)wc.stopPainting()
    if(!wc.isDestroyed()&&attach&&cdp.isAttached())cdp.detach()
  }
}
