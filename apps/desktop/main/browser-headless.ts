import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {BrowserWindow,type Session} from 'electron'
import {browserNavigationUrl,isHeadlessRequest,type BrowserObserveRequest,type BrowserItem,type BrowserInputScope,type BrowserTabTarget,
  type BrowserScreenshotObservation} from '../../../packages/contracts/browser'
import {captureRegion} from './browser-region'
import {captureError,captureIssue} from '../../../packages/contracts/capture-status'
import {BROWSER_WORLD} from './browser-document'
import {watchBrowserLog} from './browser-diagnostic-log'

export type HeadlessPage={win:BrowserWindow;id:string;documentId:string;owner:string;ready:boolean;
  snapshot?:{id:string;items:BrowserItem[]}}
/** Same Electron engine and project partition as the dock. A page lives only for one Work turn. */
export class HeadlessPages {
  private pages=new Map<string,HeadlessPage>()
  owns(contents:Electron.WebContents){
    return Array.from(this.pages.values()).some(page=>!page.win.isDestroyed()&&page.win.webContents===contents)
  }
  owned(scope:BrowserInputScope&{turnId?:string;target?:BrowserTabTarget}){
    const page=scope.turnId?this.pages.get(scope.turnId):undefined
    return page&&!page.win.isDestroyed()&&page.owner===scope.projectId+'/'+scope.conversationId&&
      page.id===scope.target?.tabId?page:undefined
  }
  resolve(scope:BrowserInputScope&{turnId?:string;target?:BrowserTabTarget}){
    const page=this.owned(scope)
    return page?.ready&&page.documentId===scope.target?.documentId?page:undefined
  }
  end(turn:string){
    const page=this.pages.get(turn)
    if(!page)return
    this.pages.delete(turn)
    if(page.win.isDestroyed())return
    const cdp=page.win.webContents.debugger
    if(cdp.isAttached())cdp.detach()
    page.win.destroy()
  }
  close(){
    for(const turn of this.pages.keys())this.end(turn)
  }
  async capture(scope:BrowserObserveRequest,session:Session,signal?:AbortSignal):Promise<BrowserScreenshotObservation>{
    const {headless:request,turnId,conversationId,projectId}=scope
    if(!turnId||!isHeadlessRequest(request)||signal?.aborted)throw captureError('BRW-317')
    const owner=projectId+'/'+conversationId
    let page=this.pages.get(turnId)
    if(request.pageId&&(!page||page.id!==request.pageId||page.owner!==owner||page.win.isDestroyed()))throw captureError('BRW-317')
    const abort=()=>this.end(turnId)
    signal?.addEventListener('abort',abort,{once:true})
    try{
      if(request.url){
        this.end(turnId)
        const width=request.viewportWidth??1440,height=request.viewportHeight??900
        const win=new BrowserWindow({show:false,skipTaskbar:true,width,height,useContentSize:true,frame:false,
          webPreferences:{session,offscreen:true,backgroundThrottling:false,sandbox:true,contextIsolation:true,
            nodeIntegration:false,disableDialogs:true,webviewTag:false}})
        const fresh:HeadlessPage={win,id:randomUUID(),documentId:randomUUID(),owner,ready:false}
        page=fresh
        this.pages.set(turnId,page)
        const wc=win.webContents
        watchBrowserLog(wc)
        wc.setFrameRate(15)
        wc.setAudioMuted(true)
        wc.setWindowOpenHandler(()=>({action:'deny'}))
        wc.on('will-prevent-unload',event=>event.preventDefault())
        wc.on('login',(event,_details,_info,callback)=>{event.preventDefault();callback()})
        const check=(event:Electron.Event & {url:string})=>{if(!browserNavigationUrl(event.url))event.preventDefault()}
        wc.on('will-redirect',check)
        wc.on('will-frame-navigate',check)
        // Electron needs a live renderer to acknowledge screen metrics before the first site script runs.
        await wc.loadURL('about:blank')
        wc.debugger.attach()
        await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride',{width,height,mobile:false,deviceScaleFactor:1,dontSetVisibleSize:true})
        await wc.loadURL(request.url)
        fresh.ready=true
        // Keep the page handle across link clicks. Until commit, only stop may use
        // the previous document ID. A new document must never inherit element refs.
        wc.on('did-start-navigation',details=>{
          if(!details.isMainFrame||details.isSameDocument)return
          fresh.snapshot=undefined
          fresh.ready=false
        })
        const committed=()=>{
          fresh.documentId=randomUUID()
          fresh.snapshot=undefined
        }
        wc.on('did-navigate',committed)
        wc.on('did-navigate-in-page',(_event,_url,main)=>{if(main)committed()})
        wc.on('did-stop-loading',()=>{
          fresh.ready=!!browserNavigationUrl(wc.getURL())&&!wc.isLoadingMainFrame()
        })
        await wc.executeJavaScriptInIsolatedWorld(BROWSER_WORLD,[{code:'document.fonts.ready.then(()=>true)'}])
      }
      if(request.pageId&&page&&!page.ready&&page.win.webContents.isLoading()){
        // A link may still be loading when Pi asks for the next image. Wait for
        // that load only, without replaying the click or opening the URL again.
        const timeout=AbortSignal.timeout(10000)
        await once(page.win.webContents,'did-stop-loading',{signal:signal?AbortSignal.any([signal,timeout]):timeout})
      }
      if(!page||!page.ready||page.win.isDestroyed()||signal?.aborted||this.pages.get(turnId)!==page)throw captureError('BRW-317')
      const wc=page.win.webContents
      const documentId=page.documentId
      if(!wc.isPainting())wc.startPainting()
      const url=browserNavigationUrl(wc.getURL())
      if(!url)throw captureError('BRW-317')
      url.search=''
      url.hash=''
      const active=page
      return await captureRegion(wc,request,true,()=>active.ready&&active.documentId===documentId&&!signal?.aborted&&this.pages.get(turnId)===active,
        {tabId:page.id,documentId,title:wc.getTitle().slice(0,160),url:url.href})
    }catch(error){
      if((request.url&&!page?.ready)||signal?.aborted)this.end(turnId)
      throw captureIssue(error)?error:captureError('BRW-317')
    }finally{
      signal?.removeEventListener('abort',abort)
      if(page&&!page.win.isDestroyed()&&!page.win.webContents.isDestroyed())page.win.webContents.stopPainting()
    }
  }
}
