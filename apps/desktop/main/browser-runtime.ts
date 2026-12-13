import {captureError,captureIssue,captureText} from '../../../packages/contracts/capture-status'
import {captureScale,framesFor,pngFits,undrawable} from './opencode-capture'
import {checkedPlan,confirmPlan,maskCss,protectionCode,redactBitmap} from './browser-protection'
import {BrowserPageMenu} from './browser-page-menu'
import {inspectElement} from './browser-inspect'
import {AnnotationPicker} from './annotation-picker'
import {samePick,cropBounds,maskIntersects,touchesMask,maxMarkBytes,validMarkTarget,validPick,type MarkTarget,type PickCommand,type PickReply,type PickFrame} from '../../../packages/contracts/browser-picker'
import {checkedPng} from '../../../packages/core/browser-captures'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { app, WebContentsView, nativeImage, session, type BrowserWindow, type Certificate, type Event, type Session, type WebContents } from 'electron'
import { browserNavigationUrl,formState, isBrowserAnnotationRequest, isBrowserNavigationInput, isBrowserPointerInput, isBrowserScrollInput,isBrowserSaveInput,
  isBrowserToolInput, MAX_ANNOTATION_NOTE, MAX_ANNOTATION_QUOTE, MAX_BROWSER_TABS } from '../../../packages/contracts/browser'
import type {
  BrowserAnnotation,
  BrowserAnnotationRequest,
  BrowserBounds,
  BrowserCommand,
  BrowserElementToolInput,
  BrowserInputOutcome,
  BrowserInputRequest,
  BrowserInputResult,
  BrowserInputScope,
  BrowserNavigationToolInput,
  BrowserPageOperation,
  BrowserObservation,
  BrowserObserveRequest,
  BrowserPoint,
  BrowserPointerToolInput,
  BrowserScreenshotObservation,
  BrowserScrollToolInput,
  BrowserState,
  BrowserTabState,
} from '../../../packages/contracts/browser'
import {BrowserSessionTabs} from './browser-session-tabs'
import {browserShortcut,deviceDimensions,projectPage,resolveBrowserAddress,type BrowserDevice,type BrowserVisit} from '../../../packages/contracts/browser-workspace'
import {savedTab,type SavedTab,type TabStore} from './browser-history'
import type {BrowserDesktop} from './browser-desktop'
import {readPageFiles,type PageFile} from './browser-files'
import type {HeadlessPage} from './browser-headless'
import {watchBrowserLog} from './browser-diagnostic-log'
import {inspectDocument} from './browser-diagnostics'
import {captureRegion,visibleFrame} from './browser-region'
import {BrowserViewport} from './browser-viewport'
import { BROWSER_WORLD, browserDocumentCode, MAX_SNAPSHOT_ITEMS, MAX_SNAPSHOT_NAME } from './browser-document'

interface Tab {
  saved?: SavedTab
  pending?: boolean
  device?: BrowserDevice
  scale?: number
  viewport?: BrowserViewport
  matches?: BrowserTabState['matches']
  findId?: number
  id: string
  view: WebContentsView
  readSnapshotId?:string
  documentId: string
  url: string
  error: string | null
  loading: boolean
  ready: boolean
}

interface ProjectBrowser {
  store?: TabStore
  dirty?: ReturnType<typeof setTimeout>
  saveFailed?: boolean
  recent: BrowserVisit[]
  closed: SavedTab[]
  download?: BrowserState['download']
  userRevision: number
  id: string
  session: Session
  tabs: Tab[]
  activeTabId: string | null
}

interface Layout {
  project: ProjectBrowser
  conversationId: string | null
  bounds: BrowserBounds
  canControl: boolean
  canNavigate: boolean
}

interface DocumentInfo { url: string; title: string; documentId: string }
type SnapshotObservation = Extract<BrowserObservation, { kind: 'snapshot' }>
type SnapshotItem = SnapshotObservation['items'][number]
interface Snapshot {
  id: string
  tab: Tab
  documentId: string
  items: SnapshotItem[]
}

interface Screenshot extends BrowserInputScope {
  masks:BrowserBounds[]
  id: string
  tab: Tab
  documentId: string
  bounds: BrowserBounds
  revision: number
  zoom: number
  width: number
  height: number
}

interface ActionAuthority {
  authorize: () => Promise<boolean>
  signal?: AbortSignal
}

interface NativeHit { x: number; y: number; allSelected?: boolean }

type ActiveNavigation = { tab: Tab; origin: string; blocked: boolean }

const MAX_CAPTURE_BYTES = 768 * 1024
const NAVIGATION_LOAD_MS = 10_000
const POINTER_STEP_MS = 16
const protectedSessions = new WeakSet<Session>()

function httpURL(value: string): URL | null {
  try {
    const url = new URL(value)
    if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password) return url
  } catch {
    return null
  }
  return null
}

function caption(value: string, limit: number): string {
  return value.replace(/[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, ' ').trim().slice(0, limit)
}

function prepareSession(browserSession: Session, setup:()=>void): void {
  if (protectedSessions.has(browserSession)) return
  protectedSessions.add(browserSession)
  browserSession.setPermissionCheckHandler(() => false)
  browserSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  browserSession.setDevicePermissionHandler(() => false)
  browserSession.setDisplayMediaRequestHandler((_request, callback) => callback(null))
  setup()
  browserSession.on('select-hid-device', (event, _details, callback) => {
    event.preventDefault()
    callback()
  })
  browserSession.on('select-usb-device', (event, _details, callback) => {
    event.preventDefault()
    callback()
  })
  browserSession.on('select-serial-port', (event, _ports, _contents, callback) => {
    event.preventDefault()
    callback('')
  })
}

function deadline<T>(task: Promise<T>, delay = 6000): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('Вкладка не ответила на запрос вовремя.')), delay)
  })
  return Promise.race([task, limit]).finally(() => clearTimeout(timer))
}

function decodeSnapshot(result: unknown): Pick<SnapshotObservation, 'items' | 'truncated'> {
  if (!result || typeof result !== 'object' || !('items' in result) || !('truncated' in result) ||
      typeof result.truncated !== 'boolean' || !Array.isArray(result.items) || result.items.length > MAX_SNAPSHOT_ITEMS)
    throw new Error('Вкладка вернула неполный снимок.')
  const items = result.items.map((item: unknown) => {
    if (typeof item !== 'object' || item === null || !('role' in item) || !('name' in item) ||
        typeof item.role !== 'string' || typeof item.name !== 'string') {
      throw new Error('Вкладка вернула неполный снимок.')
    }
    const ref = 'ref' in item && typeof item.ref === 'string' && /^e[1-9][0-9]{0,2}$/.test(item.ref) ? item.ref : undefined
    return { role: caption(item.role, 16), name: caption(item.name, MAX_SNAPSHOT_NAME), ...(ref ? { ref,...formState(item) } : {}) }
  })
  return { items, truncated: result.truncated }
}

function inputResult(request: BrowserInputRequest, outcome: BrowserInputOutcome, message: string, tab?:Pick<Tab,'id'|'documentId'>|null): BrowserInputResult {
  const nextTarget=tab?{tabId:tab.id,documentId:tab.documentId}:undefined
  return {kind:'input',actionId:request.actionId,outcome,message,...(nextTarget?{nextTarget}:{})}
}

function nativeHit(value: unknown): NativeHit | null {
  if (!value || typeof value !== 'object' || !('x' in value) || !('y' in value) ||
      typeof value.x !== 'number' || typeof value.y !== 'number' || !Number.isInteger(value.x) || !Number.isInteger(value.y)) return null
  return { x: value.x, y: value.y, allSelected: 'allSelected' in value && value.allSelected === true }
}

function pointerPosition(screenshot: Screenshot, point: BrowserPoint): BrowserPoint {
  return {
    x: Math.floor((point.x + .5) * screenshot.bounds.width / screenshot.width),
    y: Math.floor((point.y + .5) * screenshot.bounds.height / screenshot.height),
  }
}

// Native events can arrive after the next renderer read. Only poll the observed state.
async function waitForInputState(read: () => Promise<unknown>, valid: () => boolean, matches: (value:unknown) => boolean): Promise<boolean> {
  const until = performance.now() + 750
  while (valid()) {
    const state = await read()
    if (valid() && matches(state)) return true
    if (performance.now() >= until) return false
    await delay(20)
  }
  return false
}

export class BrowserRuntime {
  readonly picker=new AnnotationPicker()
  #inspection?:{scope:PickCommand;controller:AbortController}
  readonly #pageMenu=new BrowserPageMenu()
  readonly #sessions=new BrowserSessionTabs<ProjectBrowser,Tab>()
  readonly #ownedContents = new WeakSet<WebContents>()
  #layout: Layout | null = null
  #attached: WebContentsView | null = null
  #actualBounds: BrowserBounds | null = null
  #activity?: { project: ProjectBrowser; kind: 'reading' | 'acting' }
  #activityTimer?: ReturnType<typeof setTimeout>
  #activeNavigation: ActiveNavigation | null = null
  #snapshotRefs: Snapshot | null = null
  #screenshotRef: Screenshot | null = null
  #agentInput: Tab | null = null
  #applying = false
  #capture:AbortController|null=null
  #observing = false
  #revision = 0
  #closed = false
  #visibleScopeReported: BrowserInputScope | null = null

  constructor(
    private readonly window: BrowserWindow,
    private readonly onState: (state: BrowserState) => void,
    private readonly onVisibleScope?: (scope: BrowserInputScope | null) => void,
    private readonly onFault?: (code:'BRW-303'|'BRW-304'|'BRW-305',projectId:string)=>void,
    private readonly desktop?:BrowserDesktop,
    private readonly locale:()=>'ru'|'en'=()=>'ru',
  ) {
    window.on('resize', this.#updateBounds)
    window.on('show', this.#refreshForVisibility)
    window.on('restore', this.#refreshForVisibility)
    window.on('hide', this.#revokeForVisibility)
    window.on('minimize', this.#revokeForVisibility)
    app.on('select-client-certificate', this.#denyClientCertificate)
  }

  async desktopAction(command:Extract<BrowserCommand,{type:'open.html'|'site.clear'}>){
    const project=this.#layout?.project
    if(!project || project.id!==command.projectId || !this.desktop || this.picker.busy)throw Error('Браузер недоступен.')
    const tab=this.#activeTab(project)
    if(command.type==='open.html'){
      const url=await this.desktop.openHtml(project.id)
      if(url){
        if(this.#layout?.project!==project||this.#activeTab(project)!==tab)throw Error('Вкладка изменилась.')
        this.handle({type:'navigate',projectId:project.id,url})
      }
    }else if(command.type==='site.clear'){
      const url=tab?.ready&&httpURL(tab.view.webContents.getURL())
      if(!url||url.origin!==command.origin)throw Error('Сайт изменился. Откройте данные сайта повторно.')
      await project.session.clearData({origins:[url.origin],dataTypes:['cookies','localStorage','indexedDB','serviceWorkers','cache']})
      project.userRevision++
    }
    return null
  }

  handle(command: BrowserCommand): BrowserState | null {
    if (this.#closed || this.window.isDestroyed()) throw new Error('Браузер закрыт.')
    if (command.type === 'layout') return this.#handleLayout(command)
    if(this.picker.busy)throw Error('Завершите выбор фрагмента или отмените его.')

    const layout = this.#layout
    if (layout === null || layout.project.id !== command.projectId) throw new Error('Откройте браузер нужного проекта.')
    const project = layout.project

    switch (command.type) {
      case 'page.menu': {
        const tab=this.#activeTab(project)
        if(tab?.id===command.tabId)this.#showMenu(project,tab)
        return null
      }
      case 'annotation.open': {
        if(layout.conversationId!==command.conversationId)throw new Error('Откройте исходный чат.')
        const original=project.tabs.find(t=>t.id===command.tabId&&t.documentId===command.documentId&&t.ready&&!t.loading)
        if(original&&this.#metadata(original).url===command.url){
          this.#activate(project,original)
          break
        }
        // A saved address can be revisited, but a historical target never authorizes input.
        const url=projectPage(command.url,project.id)??browserNavigationUrl(command.url)
        if(!url||url.search||url.hash)throw new Error('Адрес источника недоступен.')
        const next=this.#newTab(project)
        this.#activate(project,next)
        this.#beginNavigation(next,url.href)
        void next.view.webContents.loadURL(url.href).catch(()=>undefined)
        break
      }
      case 'open.html': case 'site.clear': throw Error('Требуется окно приложения.')
      case 'history.clear':
        project.recent=[]
        project.closed=[]
        this.#scheduleSave(project)
        break
      case 'tab.restore': {
        const saved=project.closed.at(-1)
        if(saved){
          const tab=this.#newTab(project,saved)
          project.closed.pop()
          this.#activate(project,tab)
        }
        break
      }
      case 'find': {
        const tab=this.#findTab(project,command.tabId)
        const contents=tab.view.webContents
        if(!command.query)this.#endFind(tab)
        else if(tab.ready&&tab.id===project.activeTabId){
          const fresh=!command.direction||tab.matches?.query!==command.query
          tab.findId=contents.findInPage(command.query,{forward:command.direction!=='previous',findNext:fresh})
          if(fresh)tab.matches={query:command.query,active:0,total:0}
          this.#invalidateInputSnapshot()
        }
        break
      }
      case 'zoom': case 'device': {
        const tab=this.#activeTab(project)
        if(!tab)break
        if(command.type==='device' && command.tabId && tab.id!==command.tabId)return null
        if(command.type==='device')tab.device=command.device
        else tab.view.webContents.setZoomFactor(command.percent/100)
        this.#invalidateInputSnapshot()
        this.#updateBounds()
        break
      }
      case 'tab.new':
        this.#activate(project, this.#newTab(project))
        break
      case 'tab.select':
        this.#activate(project, this.#findTab(project, command.tabId))
        break
      case 'tab.close': {
        const target = this.#findTab(project, command.tabId)
        this.#revoke()
        this.#closeTab(project, target, true)
        break
      }
      case 'navigate': {
        const url = projectPage(command.url,project.id)??httpURL(resolveBrowserAddress(command.url)??'')
        if (!url) throw new Error('Введите адрес HTTP или HTTPS без имени пользователя и пароля.')
        const tab = this.#activeTab(project) ?? this.#newTab(project)
        this.#activate(project, tab)
        this.#beginNavigation(tab, url.href)
        void tab.view.webContents.loadURL(url.href).catch(() => undefined)
        break
      }
      default:
        this.#revoke()
        this.#controlNavigation(project, command.type)
    }

    project.userRevision++
    return this.#emit(project)
  }

  readyFor(request:BrowserInputScope):boolean{return this.#browserContext(request)!==null}

  async observe(request: BrowserObserveRequest,signal?:AbortSignal): Promise<BrowserObservation> {
    if(request.headless){
      if(this.#closed||!this.desktop||request.type!=='screenshot')throw captureError('BRW-317')
      return this.desktop.headless.capture(request,this.#partition(request.projectId),signal)
    }
    const page=this.desktop?.headless.resolve(request)
    if(page&&request.type==='diagnostic'){
      const wc=page.win.webContents
      return inspectDocument(wc,request,()=>!signal?.aborted&&this.desktop?.headless.resolve(request)===page&&!wc.isDestroyed()&&!wc.isLoadingMainFrame())
    }
    if(page&&request.type==='screenshot'&&request.screenshot){
      const wc=page.win.webContents
      const url=browserNavigationUrl(wc.getURL())
      if(!url)throw captureError('BRW-317')
      url.search='';url.hash=''
      const options=request.screenshot
      if('snapshotId' in options&&page.snapshot?.id!==options.snapshotId)throw captureError('BRW-323')
      return captureRegion(wc,options,true,()=>!signal?.aborted&&this.desktop?.headless.resolve(request)===page,
        {tabId:page.id,documentId:page.documentId,title:caption(wc.getTitle(),200),url:url.href})
    }
    if(request.type==='files'&&page&&this.desktop&&request.target){
      return {kind:'files',...request.target,files:this.desktop.downloads.list(page.win.webContents)}
    }
    if(page&&request.type==='snapshot'){
      const contents=page.win.webContents
      const snapshotId=randomUUID()
      const code=browserDocumentCode({kind:'snapshot',snapshotId,includeTargets:!!request.allowInput,find:request.find,offscreen:true})
      const data=decodeSnapshot(await deadline(contents.executeJavaScriptInIsolatedWorld(BROWSER_WORLD,[{code}])))
      if(signal?.aborted||this.desktop?.headless.resolve(request)!==page)throw captureError('BRW-317')
      const url=browserNavigationUrl(contents.getURL())
      if(!url)throw captureError('BRW-317')
      url.search='';url.hash=''
      page.snapshot={id:snapshotId,items:data.items}
      return {kind:'snapshot',...data,tabId:page.id,documentId:page.documentId,snapshotId,url:url.href,title:caption(contents.getTitle(),200)}
    }
    if(request.type==='diagnostic'&&request.target&&request.diagnostic&&
      (this.picker.busy||!this.#visibleScope(request,request.target))){
      return {kind:'diagnostic',op:request.diagnostic.op,...request.target,data:{outcome:'rejected',
        reason:this.picker.busy?'Finish the current selection first.':'The page changed. Refresh your browser target.'}}
    }
    if(this.picker.busy)throw captureError('BRW-310')
    if(request.type==='screenshot'){
      if(this.#closed||this.window.isDestroyed()||undrawable(this.window)||!this.#browserContext(request))throw captureError('BRW-307')
      // Screenshots need the visible surface, not keyboard focus. Input still needs focus.
    }
    const context=this.#browserContext(request,request.target)
    if(!context)throw captureError('BRW-309')
    const project = context.layout.project
    const finish = this.#showActivity(project, 'reading')
    try {
      if (request.type === 'tabs') return { ...this.#tabs(request), userRevision: project.userRevision }
      if (!request.target) throw captureError('BRW-309')
      const { tab } = context
      if(request.type==='diagnostic'){
        const report=await inspectDocument(tab.view.webContents,request,()=>!signal?.aborted&&this.#visibleScope(request,request.target)===tab)
        return {...report,userRevision:project.userRevision}
      }
      if(request.type==='files'){
        if(!this.desktop)throw captureError('BRW-309')
        return {kind:'files',...request.target,files:this.desktop.downloads.list(tab.view.webContents)}
      }
      if (request.type === 'snapshot' && !tab.url && !tab.loading && !tab.ready) {
        return { kind:'snapshot', empty:true, truncated:false, userRevision:project.userRevision,
          tabId:tab.id, documentId:tab.documentId, url:'', title:'', items:[] }
      }
      return await this.#observePage(request, project, signal)
    } finally { finish() }
  }

  async #observePage(request: BrowserObserveRequest, project: ProjectBrowser, signal?: AbortSignal): Promise<BrowserObservation> {
    const userRevision = project.userRevision
    const tab = this.#observeTarget(request)
    const documentId = tab.documentId
    const revision = this.#revision
    const bounds = this.#actualBounds
    const capture = request.type === 'screenshot'
    if (this.#observing || bounds === null || (capture && this.#applying)) throw new Error('Наблюдение за вкладкой сейчас недоступно.')
    const zoom = capture ? tab.view.webContents.getZoomFactor() : 1
    const metadata = this.#metadata(tab)

    this.#observing = true
    if (capture) this.#screenshotRef = null
    try {
      const options=request.screenshot
      if(capture&&options&&options.mode!=='viewport'){
        // Manual input invalidates interaction refs, but a read can still remeasure the same node.
        if('snapshotId' in options&&tab.readSnapshotId!==options.snapshotId)throw captureError('BRW-323')
        const current=()=>!signal?.aborted&&revision===this.#revision&&this.#actualBounds===bounds&&
          this.#visibleScope(request,request.target)===tab&&tab.view.webContents.getZoomFactor()===zoom
        const shot=await captureRegion(tab.view.webContents,options,false,current,{...metadata,tabId:tab.id})
        if(!current())throw captureError('BRW-309')
        return {...shot,userRevision:project.userRevision}
      }
      const captured=capture?await this.#screenshot(tab,metadata,bounds,signal):undefined
      if(captured&&options)captured.shot.frame=await visibleFrame(tab.view.webContents,options.vision)
      const observation=captured?.shot??await this.#snapshot(tab,metadata,request.find)
      // Resizing the panel can move a screenshot without changing the shared document.
      if (revision !== this.#revision || this.#observeTarget(request) !== tab || tab.documentId !== documentId ||
          (capture && (this.#actualBounds !== bounds || tab.view.webContents.getZoomFactor() !== zoom))) {
        throw captureError('BRW-309')
      }
      if (observation.kind === 'screenshot' && userRevision === project.userRevision) {
        this.#screenshotRef = {
          masks:captured?.masks??[],id: observation.screenshotId, tab, projectId: request.projectId, conversationId: request.conversationId,
          documentId, bounds, revision, zoom, width: observation.width, height: observation.height,
        }
      }
      if (observation.kind === 'snapshot' && observation.snapshotId) {
        tab.readSnapshotId=observation.snapshotId
        this.#snapshotRefs = { id: observation.snapshotId, tab, documentId, items: observation.items }
      }
      return { ...observation, userRevision: project.userRevision }
    } finally {
      this.#observing = false
    }
  }

  async pick(command:PickCommand):Promise<PickReply>{
    if(this.#closed||this.window.isDestroyed()||!validPick(command,MAX_ANNOTATION_NOTE))throw Error('Некорректный выбор.')
    if(command.type==='cancel'){
      if(this.#inspection&&samePick(this.#inspection.scope,command))this.#inspection.controller.abort()
      if(this.picker.cancel(command)){this.#capture?.abort();this.#updateBounds();this.#emitCurrent()}
      return {kind:'cancelled'}
    }
    if(command.type==='attach'||command.type==='attachMany'){
      const layout=this.#layout
      const tab=layout&&this.#activeTab(layout.project)
      if(!layout||!tab||layout.conversationId!==command.conversationId||
          !this.#sessions.visible(command,layout.project,tab,command)||tab.view.webContents.isDestroyed()||
          !this.window.isVisible()||this.window.isMinimized()||!tab.ready||tab.loading)
        throw Error('Вкладка изменилась. Выберите фрагмент заново.')
      const {annotations,frame}=this.picker.pickMany(command,command.type==='attach'?[command]:command.items)
      const image=nativeImage.createFromBuffer(Buffer.from(frame.bytes))
      const size=image.getSize()
      if(image.isEmpty()||!size.width||!size.height)throw Error('Снимок пуст.')
      // Build every crop before publishing any draft. An invalid crop leaves the frame editable.
      const prepared=annotations.map(annotation=>{
        let crop=image.crop(cropBounds(annotation.mark.box,size.width,size.height))
        for(let pass=0;pass<6&&!crop.isEmpty();pass++){
          const {width:w,height:h}=crop.getSize()
          const scale=Math.min(pass===0?1:.7,512/w,384/h)
          if(scale<1)crop=crop.resize({width:Math.max(1,Math.floor(w*scale)),height:Math.max(1,Math.floor(h*scale))})
          const png=crop.toPNG({scaleFactor:1})
          if(png.length<24||png.length>maxMarkBytes)continue
          const width=png.readUInt32BE(16),height=png.readUInt32BE(20)
          if(width>512||height>384||!checkedPng(png,width,height))continue
          return {annotation,bytes:new Uint8Array(png),draft:{id:annotation.mark.id,width,height,base64:png.toString('base64')}}
        }
        throw captureError('BRW-315')
      })
      const items=prepared.map(({annotation,bytes,draft})=>{
        this.picker.remember(annotation,draft)
        return {annotation,bytes}
      })
      this.picker.cancel(command);this.#updateBounds();this.#emitCurrent()
      return command.type==='attach'?{kind:'attached',...items[0]}:{kind:'attachedMany',items}
    }
    const tab=this.#visibleScope(command,command)
    if(!tab||!this.#actualBounds||this.picker.busy||this.#inspection||this.#applying||this.#observing)
      throw Error('Дождитесь загрузки страницы и окончания действия.')
    let hit:Awaited<ReturnType<typeof inspectElement>>
    if(command.type==='inspect'){
      this.#pageMenu.close(this.window)
      const controller=new AbortController()
      this.#inspection={scope:command,controller}
      try{
        hit=await inspectElement(tab.view.webContents,controller.signal)
        if(!hit||controller.signal.aborted)return {kind:'cancelled'}
      }finally{this.#inspection=undefined}
    }
    const bounds=this.#actualBounds
    if(!bounds||this.#visibleScope(command,command)!==tab||this.#applying||this.#observing)throw captureError('BRW-309')
    this.#revoke()
    const metadata=this.#metadata(tab),revision=this.#revision,zoom=tab.view.webContents.getZoomFactor()
    const attempt=this.picker.begin(command)
    try{
      const {shot,masks,targets}=await this.#screenshot(tab,metadata,bounds,undefined,!hit)
      if(hit&&maskIntersects(hit.target.box,masks))throw captureError('BRW-314')
      if(this.#revision!==revision||this.#visibleScope(command,command)!==tab||bounds!==this.#actualBounds||
          tab.view.webContents.getZoomFactor()!==zoom)throw captureError('BRW-309')
      if(!shot.imageBase64)throw Error('Не удалось проверить формат снимка.')
      const bytes=Buffer.from(shot.imageBase64,'base64')
      if(!checkedPng(bytes,shot.width,shot.height))throw Error('Не удалось проверить формат снимка.')
      const frame:PickFrame={kind:'frame',id:command.id,...metadata,projectId:command.projectId,conversationId:command.conversationId,
        tabId:tab.id,capturedAt:new Date().toISOString(),width:shot.width,height:shot.height,masks,
        ...(hit?{path:hit.path,targets:[hit.target]}:{targets}),bytes:new Uint8Array(bytes)}
      if(!this.picker.finish(attempt,frame))throw Error('Выбор отменён.')
      // A native child sits above the DOM. Detach only after the frozen frame passes every guard.
      this.#attach(null);this.#reportVisibleScope();this.#emitCurrent()
      return frame
    }catch(error){
      if(this.picker.cancel(command)){this.#capture?.abort();this.#updateBounds();this.#emitCurrent()}
      throw error
    }
  }

  async annotation(request: BrowserAnnotationRequest): Promise<BrowserAnnotation> {
    if (!isBrowserAnnotationRequest(request)) throw new Error('Проверьте текст аннотации.')
    const tab = this.#visibleScope(request)
    if (tab === null) throw new Error('Откройте видимую страницу текущего чата.')
    const revision = this.#revision
    const bounds = this.#actualBounds
    const metadata = this.#metadata(tab)
    const selection = await this.#execute(tab, browserDocumentCode({ kind: 'annotation' }))
    if (bounds !== this.#actualBounds || revision !== this.#revision || this.#visibleScope(request) !== tab ||
        tab.documentId !== metadata.documentId) {
      throw new Error('Вкладка изменилась до создания аннотации.')
    }
    const quote = typeof selection === 'string' ? caption(selection, MAX_ANNOTATION_QUOTE) : ''
    return {
      ...metadata, projectId: request.projectId, conversationId: request.conversationId, tabId: tab.id,
      note: request.note.trim(), ...(quote ? { quote } : {}),
    }
  }

  async input(request: BrowserInputRequest, authorize: () => Promise<boolean>, signal?: AbortSignal): Promise<BrowserInputResult> {
    if (!isBrowserToolInput(request) || signal?.aborted) {
      return inputResult(request, 'rejected', 'Управление вкладкой для этого чата недоступно.')
    }
    const page=this.desktop?.headless.owned(request)
    if(page&&(page.documentId!==request.target.documentId||(!page.ready&&request.operation.kind!=='stop'))){
      return inputResult(request,'stale_ref','Фоновая страница изменилась. Получите новый фрагмент по pageId.')
    }
    if(isBrowserSaveInput(request)){
      const desktop=this.desktop
      const context=page?undefined:this.#browserContext(request,request.target)
      const contents=page?.win.webContents??context?.tab.view.webContents
      const current=()=>!signal?.aborted&&!contents?.isDestroyed()&&(page?desktop?.headless.resolve(request)===page:
        this.#canControl(request)&&this.#browserContext(request,request.target)?.tab.view.webContents===contents)
      if(!desktop||!contents||!current())return inputResult(request,'stale_ref','Вкладка изменилась.')
      const {fileId,path}=request.operation
      const finish=context&&this.#showActivity(context.layout.project,'acting')
      try{
        const root=await desktop.root(request.projectId)
        const outcome=await desktop.downloads.save(contents,fileId,root,path,async()=>current()&&await deadline(authorize()),current,request.capturePng)
        return inputResult(request,outcome,outcome==='applied'?'Файл сохранён.':'Сохранение не подтверждено.')
      }finally{finish?.()}
    }
    if(page){
      if(isBrowserNavigationInput(request)){
        const op=request.operation
        if('url' in op||'tabId' in op)return inputResult(request,'rejected','Для фоновой страницы используйте browser_headless.')
        return this.#applyPageOperation(request,op,{authorize,signal},page)
      }
      if(isBrowserScrollInput(request)||isBrowserPointerInput(request)){
        return inputResult(request,'rejected','Для этих действий нужна общая вкладка.')
      }
      return this.#applyInput(request,{authorize,signal},page)
    }
    if(this.#capture)return inputResult(request,'rejected',captureText('BRW-312'))
    if(this.picker.busy)return inputResult(request,'rejected','Пользователь выделяет область страницы.')
    if (this.#applying) return inputResult(request, 'rejected', 'Дождитесь результата предыдущего действия.')
    const context = this.#browserContext(request)
    if (!context) return inputResult(request, 'rejected', 'Откройте видимую панель браузера текущего чата.')
    const finish = this.#showActivity(context.layout.project, 'acting')
    this.#applying = true
    try {
      const authority = { authorize, signal }
      if (isBrowserNavigationInput(request)) return await this.#applyNavigation(request, authority)
      if (isBrowserScrollInput(request)) return await this.#scroll(request, authority)
      if (isBrowserPointerInput(request)) return await this.#applyPointer(request, authority)
      return await this.#applyInput(request, authority)
    } catch {
      return inputResult(request, 'unknown', 'Результат действия неизвестен. Проверьте вкладку вручную.')
    } finally { this.#applying = false; finish() }
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    this.desktop?.headless.close()
    this.window.off('resize', this.#updateBounds)
    this.window.off('show', this.#refreshForVisibility)
    this.window.off('restore', this.#refreshForVisibility)
    this.window.off('hide', this.#revokeForVisibility)
    this.window.off('minimize', this.#revokeForVisibility)
    app.off('select-client-certificate', this.#denyClientCertificate)
    this.clearLayout()
    for (const project of this.#sessions.values()) {
      if(project.dirty)this.#flush(project)
      for (const tab of project.tabs) this.#destroyTab(tab)
    }
    this.picker.clear()
    this.#sessions.clear()
  }

  clearLayout(): void {
    clearTimeout(this.#activityTimer)
    this.#activity = undefined
    this.#revoke()
    this.#layout = null
    this.#attach(null)
    this.#reportVisibleScope()
  }

  #partition(projectId:string){
    const browserSession=session.fromPartition(`persist:pipa-browser-${projectId}`)
    prepareSession(browserSession,()=>{
      if(process.platform!=='darwin'&&!browserSession.getSpellCheckerLanguages().length){
        const tags=['ru','en-US'].filter(t=>browserSession.availableSpellCheckerLanguages.includes(t))
        if(tags.length)browserSession.setSpellCheckerLanguages(tags)
      }
      this.desktop?.register(browserSession,projectId)
      browserSession.on('will-download',(event,item,source)=>{
        if(source&&this.desktop?.headless.owns(source)){
          try{this.desktop.downloads.track(source,item)}catch{event.preventDefault()}
          return
        }
        const project=this.#layout?.project
        if(!project||project.id!==projectId||!this.desktop||!source||
          this.#activeTab(project)?.view.webContents!==source){event.preventDefault();return}
        const name=caption(item.getFilename(),120)
        const report=(status:NonNullable<BrowserState['download']>['status'])=>{
          project.download={name,status}
          if(!this.#closed&&this.#layout?.project===project)this.#emit(project)
        }
        try{
          const path=this.desktop.saveAs(name)
          if(!path){event.preventDefault();report('cancelled');return}
          this.desktop.downloads.track(source,item,path)
          item.once('done',(_event,status)=>report(status))
          report('running')
        }catch{event.preventDefault();report('interrupted')}
      })
    })
    return browserSession
  }

  #handleLayout(command: Extract<BrowserCommand, { type: 'layout' }>): BrowserState | null {
    if(command.projectId===null||command.bounds===null){
      if(command.projectId===null||this.#layout?.project.id===command.projectId&&this.#layout?.conversationId===command.conversationId)
        this.clearLayout()
      return null
    }
    const projectId=command.projectId
    const project=this.#sessions.resolve({projectId,conversationId:command.conversationId},()=>{
      const browserSession=this.#partition(projectId)
      const next:ProjectBrowser={id:projectId,session:browserSession,tabs:[],activeTabId:null,userRevision:0,
        store:this.desktop?.store(projectId,command.conversationId),recent:[],closed:[]}
      let history
      try{history=next.store?.read()}catch{next.saveFailed=true}
      if(history){
        next.recent=history.recent
        for(const saved of history.tabs)this.#newTab(next,saved)
      }
      next.activeTabId=(next.tabs[history?.active??0]??this.#newTab(next)).id
      return next
    })
    const canControl = command.canControl === true
    const canNavigate = command.canNavigate ?? canControl
    const changed = this.#layout?.project !== project || this.#layout.conversationId !== command.conversationId ||
      this.#layout.canControl !== canControl || this.#layout.canNavigate !== canNavigate
    if (changed) this.#revoke()
    this.#layout = { project, conversationId: command.conversationId, bounds: command.bounds, canControl, canNavigate }
    this.#updateBounds()
    if (!changed && command.boundsOnly) return null
    this.#restore(this.#activeTab(project))
    return this.#state(project)
  }

  #newTab(project: ProjectBrowser,saved?:SavedTab): Tab {
    if(project.tabs.length>=MAX_BROWSER_TABS)throw new Error('Достигнут лимит вкладок этого чата.')
    const view = new WebContentsView({
      webPreferences: {
        session: project.session,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        nodeIntegrationInWorker: false,
        webviewTag: false,
        safeDialogs: true,
        disableHtmlFullscreenWindowResize: true,
        devTools: false,
      },
    })
    const contents = view.webContents
    watchBrowserLog(contents)
    const tab: Tab = { id: randomUUID(), view, documentId: randomUUID(), url: '', error: null, loading: false, ready: false }
    if(saved?.entries.length){
      tab.saved=saved
      tab.pending=true
      tab.url=saved.entries[saved.index].url
    }
    project.tabs.push(tab)
    this.#ownedContents.add(contents)
    view.setVisible(false)
    contents.setWindowOpenHandler(({url,disposition,postBody}) => {
      // Route ordinary target=_blank links into the same chat. Never replay a form as a GET.
      const link=httpURL(url)??(projectPage(contents.getURL(),project.id)&&projectPage(url,project.id))
      if(this.desktop&&link&&!postBody&&['foreground-tab','background-tab'].includes(disposition)&&
        this.#layout?.project===project&&project.activeTabId===tab.id&&project.tabs.length<MAX_BROWSER_TABS){
        const next=this.#newTab(project)
        if(disposition==='foreground-tab')this.#activate(project,next)
        this.#beginNavigation(next,link.href)
        void next.view.webContents.loadURL(link.href).catch(()=>undefined)
        this.#emit(project)
      }
      return {action:'deny'}
    })
    contents.on('context-menu',(event,params)=>{
      event.preventDefault()
      this.#showMenu(project,tab,params)
    })
    contents.on('will-prevent-unload', (event) => event.preventDefault())
    contents.on('login', (event, _details, _authInfo, callback) => {
      event.preventDefault()
      callback()
    })
    contents.on('select-bluetooth-device', (event, _devices, callback) => {
      event.preventDefault()
      callback('')
    })
    contents.on('before-input-event', (_event, input) => {
      if(input.type!=='keyDown'||this.#agentInput===tab)return
      this.#manualInput(project, tab)
      const action=browserShortcut(input.key,input.code,input.control||input.meta,input.shift,input.alt)
      if(action&&this.#layout?.project===project&&project.activeTabId===tab.id&&!this.picker.busy){
        _event.preventDefault()
        if(action==='address'||action==='find'||action==='new')this.window.webContents.focus()
        this.window.webContents.send('pipa:browser-shortcut',{projectId:project.id,conversationId:this.#layout.conversationId,action})
      }
    })
    contents.on('found-in-page',(_event,result)=>{
      if(tab.findId!==result.requestId||!tab.matches||!result.finalUpdate)return
      tab.matches={query:tab.matches.query,active:result.activeMatchOrdinal,total:result.matches}
      if(this.#layout?.project===project)this.#emit(project)
    })
    contents.on('before-mouse-event', (_event, input) => {
      if (input.type === 'mouseDown' || input.type === 'mouseWheel') this.#manualInput(project, tab)
    })
    this.#trackNavigation(project, tab, contents)
    return tab
  }

  #endFind(tab:Tab){
    if(tab.findId===undefined)return
    tab.findId=undefined
    tab.matches=undefined
    tab.view.webContents.stopFindInPage('clearSelection')
  }

  #remember(project:ProjectBrowser,tab:Tab,add:boolean){
    const contents=tab.view.webContents
    if(!project.store||tab.pending||!tab.ready||contents.isDestroyed()||!project.tabs.includes(tab))return
    const history=contents.navigationHistory
    const saved=savedTab(history.getAllEntries(),history.getActiveIndex(),project.id)
    const page=saved.entries[saved.index]
    if(!page)return
    page.title=caption(contents.getTitle(),120)||page.title
    tab.saved=saved
    if(add)project.recent=[page,...project.recent.filter(item=>item.url!==page.url)].slice(0,100)
    else project.recent=project.recent.map(item=>item.url===page.url?page:item)
    this.#scheduleSave(project)
  }

  #scheduleSave(project:ProjectBrowser){
    if(!project.store||this.#closed||project.dirty)return
    project.dirty=setTimeout(()=>this.#flush(project),250)
  }

  #flush(project:ProjectBrowser){
    clearTimeout(project.dirty)
    project.dirty=undefined
    const before=!!project.saveFailed
    try{
      project.store?.write({tabs:project.tabs.map(t=>t.saved??{entries:[],index:0}),
        active:project.tabs.findIndex(t=>t.id===project.activeTabId),recent:project.recent})
      project.saveFailed=false
    }catch{project.saveFailed=true}
    if(before!==project.saveFailed&&!this.#closed&&this.#layout?.project===project)this.#emit(project)
  }

  #restore(tab:Tab|null){
    if(!tab?.pending||!tab.saved)return
    tab.pending=false
    tab.loading=true
    const contents=tab.view.webContents
    const loading=tab.saved.entries.length===1?contents.loadURL(tab.url):contents.navigationHistory.restore(tab.saved)
    void loading.catch(()=>{
      if(!contents.isDestroyed()&&!tab.ready&&!contents.isLoadingMainFrame()){
        tab.loading=false
        tab.error??='Не удалось восстановить страницу.'
        this.#emitCurrent()
      }
    })
  }

  #trackNavigation(project: ProjectBrowser, tab: Tab, contents: WebContents): void {
    const addressOf=(value:string)=>httpURL(value)??projectPage(value,project.id)
    const update = () => {
      if (!this.#closed && !this.window.isDestroyed() && project.tabs.includes(tab) && this.#layout?.project === project) {
        this.#emit(project)
      }
    }
    const blockExternal = (event: Event & { url: string; isMainFrame: boolean }) => {
      const address = httpURL(event.url)
      const active = this.#activeNavigation
      if (event.isMainFrame && active?.tab === tab && address?.origin !== active.origin) {
        event.preventDefault()
        active.blocked = true
        this.#invalidate(tab)
        tab.ready = false
        tab.error = 'Откройте конечный адрес на другом сайте отдельным действием.'
        update()
        return
      }
      if (address || (projectPage(contents.getURL(),project.id)&&projectPage(event.url,project.id))) return
      event.preventDefault()
      if (event.isMainFrame) {
        this.#invalidate(tab)
        tab.ready = false
        tab.error = 'Разрешены только HTTP- и HTTPS-страницы без учётных данных в адресе.'
        update()
      }
    }
    contents.on('will-frame-navigate', blockExternal)
    contents.on('will-redirect', blockExternal)
    contents.on('did-start-navigation', (event) => {
      if (event.isMainFrame && !event.isSameDocument) {
        this.#beginNavigation(tab, addressOf(event.url)?.href ?? tab.url)
        update()
      }
    })
    contents.on('did-navigate', (_event, url) => {
      tab.url = addressOf(url)?.href ?? ''
      update()
    })
    contents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      if (!isMainFrame) return
      this.#invalidate(tab, this.#preservesNavigation(tab, url))
      tab.url = addressOf(url)?.href ?? ''
      tab.loading = contents.isLoadingMainFrame()
      tab.ready = tab.error === null && tab.url.length > 0
      this.#remember(project,tab,true)
      update()
    })
    contents.on('dom-ready', () => {
      tab.ready = tab.error === null && addressOf(contents.getURL()) !== null
      this.#remember(project,tab,true)
      if(this.#attached===tab.view&&tab.device&&tab.device!=='auto')this.#updateBounds()
      update()
    })
    contents.on('did-stop-loading', () => {
      tab.loading = false
      // Downloads and stopped provisional loads leave the previous document visible.
      const committed=addressOf(contents.getURL())
      if(!tab.error&&committed&&!contents.isLoadingMainFrame()){
        tab.url=committed.href
        tab.ready=true
      }
      update()
    })
    contents.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => {
      if (!isMainFrame || code === -3) return
      this.onFault?.('BRW-303',project.id)
      this.#invalidate(tab)
      tab.loading = false
      tab.ready = false
      tab.error = `Не удалось открыть страницу (${code}).`
      update()
    })
    contents.on('page-title-updated',()=>{this.#remember(project,tab,false);update()})
    let lastConsoleError=0
    contents.on('console-message',details=>{
      // Never forward the page's message, stack, URL or source. Coalesce untrusted bursts per tab.
      if(details.level==='error'&&Date.now()-lastConsoleError>=5000){
        lastConsoleError=Date.now();this.onFault?.('BRW-305',project.id)
      }
    })
    contents.on('render-process-gone', () => {
      this.onFault?.('BRW-304',project.id)
      this.#invalidate(tab)
      tab.loading = false
      tab.ready = false
      tab.error = 'Страница остановилась. Перезагрузите вкладку.'
      update()
    })
  }

  #beginNavigation(tab: Tab, url: string): void {
    this.#endFind(tab)
    this.#invalidate(tab, this.#preservesNavigation(tab, url))
    tab.url = url
    if (this.#attached === tab.view && url && !tab.view.getVisible()) tab.view.setVisible(true)
    tab.error = null
    tab.loading = true
    tab.ready = false
  }

  #showMenu(project:ProjectBrowser,tab:Tab,params?:Electron.ContextMenuParams){
    const documentId=tab.documentId
    const current=()=>!this.#closed&&this.#layout?.project===project&&project.activeTabId===tab.id&&
      this.#attached===tab.view&&tab.documentId===documentId&&!this.picker.busy&&!this.#inspection
    const wc=tab.view.webContents
    if(!current()||wc.isDestroyed())return
    this.#pageMenu.show(this.window,wc,this.locale()==='ru',{
      current,manual:()=>this.#manualInput(project,tab),
      canOpen:project.tabs.length<MAX_BROWSER_TABS,canRestore:project.closed.length>0,
      navigate:action=>{
        this.#revoke()
        this.#controlNavigation(project,action==='hardReload'?'reload':action,action==='hardReload')
        this.#emit(project)
      },
      open:url=>{
        const next=this.#newTab(project)
        this.#activate(project,next)
        this.#beginNavigation(next,url)
        void next.view.webContents.loadURL(url).catch(()=>undefined)
        this.#emit(project)
      },
      shortcut:action=>{
        this.window.webContents.focus()
        this.window.webContents.send('pipa:browser-shortcut',{projectId:project.id,conversationId:this.#layout?.conversationId,action})
      }
    },params)
  }

  #controlNavigation(project: ProjectBrowser, command: BrowserPageOperation['kind'],ignoreCache=false): void {
    const tab = this.#activeTab(project)
    if (tab === null || tab.view.webContents.isDestroyed()) return
    const contents = tab.view.webContents
    const history = contents.navigationHistory
    if (command === 'reload' && !tab.url || command === 'back' && !history.canGoBack() ||
        command === 'forward' && !history.canGoForward()) return
    if (command === 'reload') this.#beginNavigation(tab, tab.url)
    else if (command !== 'stop') this.#invalidate(tab)
    this.#dispatchPageOperation(contents,command==='reload'?{kind:command,ignoreCache}:{kind:command})
    if (command === 'stop') tab.loading = false
  }

  #dispatchPageOperation(contents: WebContents, operation: BrowserPageOperation): void {
    switch(operation.kind){
      case 'back': return contents.navigationHistory.goBack()
      case 'forward': return contents.navigationHistory.goForward()
      case 'reload': return operation.ignoreCache ? contents.reloadIgnoringCache() : contents.reload()
      case 'stop': return contents.stop()
    }
  }

  #findTab(project: ProjectBrowser, id: string): Tab {
    const tab = project.tabs.find((item) => item.id === id)
    if (tab === undefined) throw new Error('Вкладка уже закрыта.')
    return tab
  }

  #activeTab(project: ProjectBrowser): Tab | null {
    return project.tabs.find((tab) => tab.id === project.activeTabId) ?? null
  }

  #preservesNavigation(tab: Tab, url: string): boolean {
    const active = this.#activeNavigation
    return active?.tab === tab && !active.blocked && httpURL(url)?.origin === active.origin
  }

  #activate(project: ProjectBrowser, tab: Tab | null): void {
    const id = tab?.id ?? null
    if (project.activeTabId !== id) {
      const previous=this.#activeTab(project)
      if(previous)this.#endFind(previous)
      this.#revoke()
      project.activeTabId = id
      this.#scheduleSave(project)
    }
    this.#updateBounds()
    this.#restore(tab)
  }

  #closeTab(project: ProjectBrowser, tab: Tab, keepBlank = false): void {
    if(tab.saved?.entries.length)project.closed=[...project.closed.slice(-9),tab.saved]
    this.#scheduleSave(project)
    const index = project.tabs.indexOf(tab)
    project.tabs.splice(index, 1)
    if (project.activeTabId === tab.id) {
      const replacement = project.tabs[Math.min(index, project.tabs.length - 1)] ??
        (keepBlank ? this.#newTab(project) : null)
      this.#activate(project, replacement)
    }
    this.#destroyTab(tab)
  }

  #destroyTab(tab: Tab): void {
    if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close({ waitForBeforeUnload: false })
  }

  #invalidate(tab: Tab, preserveNavigation = false): void {
    tab.readSnapshotId=undefined
    tab.documentId = randomUUID()
    if (this.#layout?.project.activeTabId === tab.id){
      const restore=this.picker.frozen
      this.#revoke(preserveNavigation)
      if(restore)this.#updateBounds()
    }
  }

  #revoke(preserveNavigation = false): void {
    this.#pageMenu.close(this.window)
    this.#inspection?.controller.abort()
    this.#capture?.abort()
    this.picker.cancel()
    this.#snapshotRefs = null
    this.#screenshotRef = null
    if (!preserveNavigation) this.#cancelNavigation()
    this.#revision++
  }

  #manualInput(project: ProjectBrowser, tab: Tab): void {
    if (this.#agentInput === tab || this.#layout?.project !== project || project.activeTabId !== tab.id) return
    // Both participants keep browsing. Discard old hit targets without cancelling a read or a load.
    project.userRevision++
    this.#snapshotRefs = null
    this.#screenshotRef = null
  }

  readonly #denyClientCertificate = (
    event: Event,
    contents: WebContents | null,
    _url: string,
    _certificates: Certificate[],
    choose: (value?: Certificate) => void,
  ) => {
    if (contents === null || !this.#ownedContents.has(contents)) return
    event.preventDefault()
    choose()
  }

  readonly #revokeForVisibility = () => {
    if (this.#layout === null) return
    this.#revoke()
    this.#reportVisibleScope(false)
    this.#emit(this.#layout.project)
  }

  readonly #refreshForVisibility = () => {
    this.#updateBounds()
    this.#emitCurrent()
  }

  readonly #updateBounds = () => {
    if (this.#closed || this.window.isDestroyed()) return
    const layout = this.#layout
    if (layout === null) return
    const [windowWidth, windowHeight] = this.window.getContentSize()
    const { x, y, width, height } = layout.bounds
    const clipped = { x, y, width: Math.min(width, windowWidth - x), height: Math.min(height, windowHeight - y) }
    const tab = this.#activeTab(layout.project)
    if (clipped.width <= 0 || clipped.height <= 0 || tab === null || tab.view.webContents.isDestroyed()) {
      const changed = this.#attached !== null
      this.#revoke()
      this.#attach(null)
      this.#reportVisibleScope()
      if (changed) this.#emit(layout.project)
      return
    }

    if(this.picker.frozen)return
    const device=tab.device??'auto'
    const size=deviceDimensions(device)
    tab.scale=size?Math.min(1,clipped.width/size[0],clipped.height/size[1]):1
    if(size){
      const w=Math.round(size[0]*tab.scale),h=Math.round(size[1]*tab.scale)
      clipped.x+=Math.floor((clipped.width-w)/2)
      clipped.y+=Math.floor((clipped.height-h)/2)
      clipped.width=w
      clipped.height=h
    }
    const prior = this.#actualBounds
    if (this.#attached !== tab.view || !prior || (
      prior.x !== clipped.x || prior.y !== clipped.y || prior.width !== clipped.width || prior.height !== clipped.height
    )) {
      this.#screenshotRef = null
      // Size the child view before exposing it over the shell.
      tab.view.setBounds(clipped)
      this.#attach(tab)
      this.#actualBounds = clipped
    }
    if(size&&!tab.viewport){
      tab.viewport=new BrowserViewport(tab.view.webContents,()=>{
        tab.device='auto'
        tab.error='Не удалось изменить размер экрана.'
        this.#updateBounds()
        this.#emitCurrent()
      })
    }
    if(tab.ready||!size)tab.viewport?.resize(device,tab.scale)
    this.#reportVisibleScope()
  }

  #attach(tab: Tab | null): void {
    const view = tab?.view ?? null
    if (this.#attached === view) return
    if (!this.window.isDestroyed()) {
      if (this.#attached !== null) {
        this.#attached.setVisible(false)
        this.window.contentView.removeChildView(this.#attached)
      }
      if (view !== null) {
        this.window.contentView.addChildView(view)
        view.setVisible(Boolean(tab?.url))
      }
    }
    this.#attached = view
    this.#actualBounds = null
  }

  #showActivity(project: ProjectBrowser, kind: 'reading' | 'acting') {
    clearTimeout(this.#activityTimer)
    const activity = this.#activity = { project, kind }
    this.#emitCurrent()
    // A fast observation should still be visible to the person using the page.
    return () => {
      if (this.#activity !== activity) return
      this.#activityTimer = setTimeout(() => {
        this.#activity = undefined
        this.#emitCurrent()
      }, 1500)
    }
  }

  #canControl(scope: BrowserInputScope): boolean {
    return this.#layout?.canControl === true && this.#visibleScope(scope) !== null
  }

  #sendInput(tab: Tab, event: Parameters<WebContents['sendInputEvent']>[0]): void {
    // Electron calls before-input-event/before-mouse-event for our injected events as well.
    this.#agentInput = tab
    try { tab.view.webContents.sendInputEvent(event) }
    finally { this.#agentInput = null }
  }

  #pressKey(tab: Tab, keyCode: string): void {
    this.#sendInput(tab, { type: 'keyDown', keyCode })
    if (keyCode === 'Enter') this.#sendInput(tab, { type: 'char', keyCode })
    this.#sendInput(tab, { type: 'keyUp', keyCode })
  }

  #invalidateInputSnapshot(): void {
    this.#snapshotRefs = null
    this.#screenshotRef = null
    this.#revision++
  }

  async #applyPointer(request: BrowserInputRequest & BrowserPointerToolInput,
    { authorize, signal }: ActionAuthority): Promise<BrowserInputResult> {
    const { target, operation } = request
    const rejected = () => inputResult(request, 'rejected', 'Ввод указателя недоступен или действие отменено.')
    const stale = () => inputResult(request, 'stale_ref', 'Вкладка изменилась. Получите новый browser_screenshot.')
    const unknown = () => inputResult(request, 'unknown', 'Результат действия указателя неизвестен. Проверьте вкладку вручную.')
    if (!this.#canControl(request)) return rejected()
    if (!this.window.isFocused()) return inputResult(request,'rejected',captureText('BRW-308'))
    const screenshot = this.#screenshotRef
    if (!screenshot || screenshot.id !== target.screenshotId || screenshot.tab.id !== target.tabId ||
        screenshot.projectId !== request.projectId || screenshot.conversationId !== request.conversationId ||
        screenshot.documentId !== target.documentId) return stale()
    const { tab } = screenshot
    const contents = tab.view.webContents
    const validTarget = () => !signal?.aborted && this.#screenshotRef === screenshot &&
      this.#revision === screenshot.revision && this.#actualBounds === screenshot.bounds &&
      this.window.isFocused() && this.#canControl(request) && this.#visibleScope(request) === tab &&
      tab.documentId === screenshot.documentId && contents.getZoomFactor() === screenshot.zoom
    if (!validTarget()) return stale()
    const points = operation.kind === 'click-at' ? [operation] : operation.points
    if (points.some(point => point.x >= screenshot.width || point.y >= screenshot.height)) {
      return inputResult(request, 'rejected', 'Точка находится за пределами скриншота.')
    }
    const blocked=()=>inputResult(request,'rejected',captureText('BRW-314'))
    if(touchesMask(points,screenshot.width,screenshot.height,screenshot.masks))return blocked()
    const [start, ...moves] = points.map(point => pointerPosition(screenshot, point))
    try { if (!await deadline(authorize())) return rejected() }
    catch { return rejected() }
    if (signal?.aborted || !this.#canControl(request) || !this.window.isFocused()) return rejected()
    if (!validTarget()) return stale()

    // Authorization may have taken time. Re-read geometry, not frame content, before dispatch.
    try{
      const latest=checkedPlan(await this.#execute(tab,protectionCode(false)))
      if(touchesMask(points,screenshot.width,screenshot.height,latest.masks))return blocked()
    }catch{return rejected()}
    if(!validTarget())return stale()
    let last = start
    let dispatched = false
    let releasePending = false
    const release = () => {
      if (!releasePending || contents.isDestroyed() || tab.documentId !== screenshot.documentId) return false
      releasePending = false
      this.#sendInput(tab, { type: 'mouseUp', ...last, button: 'left', clickCount: 1 })
      return true
    }
    try {
      contents.focus()
      if (!validTarget()) return stale()
      dispatched = true
      releasePending = true
      this.#sendInput(tab, { type: 'mouseDown', ...start, button: 'left', clickCount: 1, modifiers: ['leftbuttondown'] })
      for (const point of moves) {
        await delay(POINTER_STEP_MS, undefined, { signal })
        if (!validTarget()) return unknown()
        const movementX = point.x - last.x
        const movementY = point.y - last.y
        last = point
        this.#sendInput(tab, { type: 'mouseMove', ...point, modifiers: ['leftbuttondown'], movementX, movementY })
      }
      if (!validTarget() || !release()) return unknown()
      return inputResult(request, 'applied', 'События указателя отправлены видимой вкладке.')
    } catch {
      return dispatched ? unknown() : stale()
    } finally {
      if (dispatched) {
        this.#invalidateInputSnapshot()
        // Release the pointer in the document that received mouseDown.
        if (releasePending) release()
      }
    }
  }

  async #applyInput(request: BrowserInputRequest & BrowserElementToolInput, { authorize, signal }: ActionAuthority,page?:HeadlessPage): Promise<BrowserInputResult> {
    const shared = page?undefined:this.#snapshotRefs
    const snapshot = page?page.snapshot:shared
    const { target, operation } = request
    const rejected = () => inputResult(request, 'rejected', 'Управление вкладкой недоступно или действие отменено.')
    const stale = () => inputResult(request, 'stale_ref', 'Элемент или вкладка изменились. Получите новый снимок.')
    const unknown = () => inputResult(request, 'unknown', 'Результат действия неизвестен. Проверьте вкладку вручную.')
    if (!page&&!this.#canControl(request)) return rejected()
    const item = snapshot?.items.find(candidate => candidate.ref === target.ref)
    const bounds = this.#actualBounds
    if (!snapshot||snapshot.id!==target.snapshotId||!item||(!page&&(!shared||!bounds||
        shared.tab.id!==target.tabId||shared.documentId!==target.documentId)))return stale()
    const compatible=operation.kind==='hover'||operation.kind==='drop'||(item.role==='file'?operation.kind==='upload':
      item.role==='dropzone'?false:item.role==='textbox'?operation.kind==='fill'||operation.kind==='press':
      item.role==='checkbox'?operation.kind==='check':item.role==='combobox'?operation.kind==='select':operation.kind==='click')
    if(!compatible)return stale()
    const tab=shared?.tab
    const contents=page?.win.webContents??tab?.view.webContents
    if(!contents||contents.isDestroyed())return stale()
    const zoom = contents.getZoomFactor()
    const revision = this.#revision
    const validTarget = () => !signal?.aborted && !contents.isDestroyed() && (page?
      this.desktop?.headless.resolve(request)===page&&page.snapshot===snapshot:
      !!tab&&this.#revision===revision&&this.#snapshotRefs===snapshot&&this.#canControl(request)&&
      this.#visibleScope(request)===tab&&tab.documentId===target.documentId&&
      this.#actualBounds===bounds&&contents.getZoomFactor()===zoom)
    if (!validTarget()) return stale()
    try {
      if (!await deadline(authorize())) return rejected()
    } catch {
      return rejected()
    }
    if (signal?.aborted) return rejected()
    if (!page&&!this.#canControl(request)) return rejected()
    if (!validTarget()) return stale()
    const resolveTarget = (focused?: true,commit?:true,files?:PageFile[]) => {
      const code=browserDocumentCode({kind:'target',snapshotId:snapshot.id,ref:target.ref,
        operation:operation.kind==='upload'||operation.kind==='drop'?{kind:operation.kind,paths:[]}:operation,files,
        ...(focused&&{focused}),...(commit&&{commit}),...(page&&{offscreen:true})})
      return deadline(contents.executeJavaScriptInIsolatedWorld(BROWSER_WORLD,[{code}]))
    }
    const applied=()=>inputResult(request,'applied','Действие выполнено.')
    let dispatched = false
    try {
      if(!page&&operation.kind!=='hover')contents.focus()
      const state = await resolveTarget()
      if (!validTarget()) return stale()
      if (state === 'rejected') return rejected()
      const hit = nativeHit(state)
      if (!hit) return stale()
      const scale=page?1:zoom*(tab?.scale??1)
      const position = { x: Math.round(hit.x * scale), y: Math.round(hit.y * scale) }
      if (!page&&(!bounds||position.x<0||position.y<0||position.x>=bounds.width||position.y>=bounds.height))return stale()
      if(operation.kind==='upload'||operation.kind==='drop'){
        if(!this.desktop)return rejected()
        const files=await readPageFiles(await this.desktop.root(request.projectId),operation.paths).catch(()=>undefined)
        if(!files)return rejected()
        if(!validTarget())return stale()
        dispatched=true
        const outcome=await resolveTarget(undefined,true,files)
        return outcome==='applied'?applied():outcome==='rejected'?rejected():outcome==='stale_ref'?stale():unknown()
      }
      dispatched = true
      if(operation.kind==='select'){
        const outcome=await resolveTarget(undefined,true)
        return outcome==='applied'?applied():outcome==='rejected'?rejected():outcome==='stale_ref'?stale():unknown()
      }
      const matched=(value:unknown)=>value!==null&&typeof value==='object'&&'matched' in value&&value.matched===true
      if(operation.kind==='check'&&matched(state))return applied()
      if(page){
        const cdp=contents.debugger
        const send=(method:string,params:object)=>deadline(cdp.sendCommand(method,params))
        if(operation.kind==='hover'){
          await send('Input.dispatchMouseEvent',{type:'mouseMoved',...position})
        }else if(operation.kind==='press'){
          const key=operation.key
          const keyCode={Enter:13,Escape:27,ArrowUp:38,ArrowDown:40}[key]
          const args={key,code:key,windowsVirtualKeyCode:keyCode}
          await send('Input.dispatchKeyEvent',{type:'keyDown',...args,...(key==='Enter'?{text:'\r'}:{})})
          await send('Input.dispatchKeyEvent',{type:'keyUp',...args})
        }else{
          const mouse={...position,button:'left',clickCount:1}
          await send('Input.dispatchMouseEvent',{type:'mousePressed',...mouse})
          await send('Input.dispatchMouseEvent',{type:'mouseReleased',...mouse})
          if(operation.kind==='fill'){
            if(!validTarget()||!nativeHit(await resolveTarget(true,true))?.allSelected||!validTarget())return unknown()
            await send('Input.insertText',{text:operation.text})
          }
        }
      }else if(!tab)return stale()
      else if(operation.kind==='hover'){
        this.#sendInput(tab,{type:'mouseMove',...position})
      }else if (operation.kind === 'press') {
        const keyCode = operation.key === 'ArrowUp' ? 'Up' : operation.key === 'ArrowDown' ? 'Down' : operation.key
        this.#pressKey(tab, keyCode)
      } else {
        const mouse = { ...position, button: 'left' as const, clickCount: 1 }
        this.#sendInput(tab, { type: 'mouseDown', ...mouse })
        this.#sendInput(tab, { type: 'mouseUp', ...mouse })
        if (operation.kind === 'fill') {
          const readFocused = () => resolveTarget(true)
          if (!await waitForInputState(readFocused, validTarget, value=>!!nativeHit(value))) return unknown()
          contents.selectAll()
          if (!await waitForInputState(readFocused, validTarget, value=>nativeHit(value)?.allSelected===true)) return unknown()
          if (!validTarget()) return unknown()
          if (operation.text) await deadline(contents.insertText(operation.text))
          else this.#pressKey(tab, 'Backspace')
        }
      }
      if(operation.kind==='check'&&!await waitForInputState(resolveTarget,validTarget,matched))return unknown()
      return applied()
    } catch {
      return dispatched ? unknown() : stale()
    } finally {
      if(dispatched){
        if(page)page.snapshot=undefined
        else this.#invalidateInputSnapshot()
      }
    }
  }

  async #scroll(request: BrowserInputRequest & BrowserScrollToolInput, { authorize, signal }: ActionAuthority): Promise<BrowserInputResult> {
    const rejected = () => inputResult(request, 'rejected', 'Прокрутка недоступна или действие отменено.')
    const stale = () => inputResult(request, 'stale_ref', 'Вкладка изменилась. Получите новый browser_tabs.')
    if (!this.#canControl(request)) return rejected()
    const tab = this.#visibleScope(request)
    const bounds = this.#actualBounds
    if (!tab || !bounds || tab.id !== request.target.tabId || tab.documentId !== request.target.documentId) return stale()
    const revision = this.#revision
    try { if (!await deadline(authorize())) return rejected() }
    catch { return rejected() }
    if (signal?.aborted || !this.#canControl(request)) return rejected()
    if (this.#revision !== revision || this.#visibleScope(request) !== tab || this.#actualBounds !== bounds ||
        tab.documentId !== request.target.documentId) return stale()
    this.#invalidateInputSnapshot()
    this.#sendInput(tab, { type: 'mouseWheel', x: Math.floor(bounds.width / 2), y: Math.floor(bounds.height / 2),
      deltaX: 0, deltaY: -request.operation.deltaY, canScroll: true, hasPreciseScrollingDeltas: true })
    return inputResult(request, 'applied', 'Прокрутка отправлена видимой вкладке.')
  }

  async #applyPageOperation(request: BrowserInputRequest, operation: BrowserPageOperation,
    {authorize,signal}:ActionAuthority, target: Tab | HeadlessPage):Promise<BrowserInputResult>{
    const stale=()=>inputResult(request,'stale_ref','Документ изменился. Получите актуальную цель.')
    const rejected=()=>inputResult(request,'rejected','Действие недоступно в текущей вкладке.')
    const unknown=()=>inputResult(request,'unknown','Проверьте страницу перед следующим действием.')
    const contents='win' in target?target.win.webContents:target.view.webContents
    const {kind}=operation
    const current=()=>!contents.isDestroyed()&&!signal?.aborted&&('win' in target?
      this.desktop?.headless.owned(request)===target:
      this.#browserContext(request)?.tab===target&&this.#layout?.canNavigate===true)
    const valid=()=>current()&&request.target.tabId===target.id&&request.target.documentId===target.documentId
    if(!valid())return stale()
    const history=contents.navigationHistory
    if((kind==='back'&&!history.canGoBack())||(kind==='forward'&&!history.canGoForward()))return rejected()
    const offset=kind==='back'?-1:kind==='forward'?1:0
    const index=history.getActiveIndex()+offset
    const entry=()=>history.getEntryAtIndex(index)?.url
    const expected=entry()
    const loading=()=>contents.isLoading()||contents.isLoadingMainFrame()
    if(kind==='stop'){
      if(!loading())return rejected()
    }else{
      if(loading()||!expected)return rejected()
      if(!httpURL(expected)&&!('view' in target&&projectPage(expected,request.projectId)))return rejected()
    }
    try { if(!await deadline(authorize()))return rejected() } catch { return rejected() }
    if(!valid()||history.getActiveIndex()+offset!==index||entry()!==expected)return stale()
    if(loading()!==(kind==='stop'))return stale()

    // History and reload return void. A stopped load alone does not prove a
    // navigation committed, especially when the user is browsing concurrently.
    let committed:string|undefined
    const onCommit=()=>{committed=target.documentId}
    const onInPage=(_event:Event,_url:string,main:boolean)=>{if(main)onCommit()}
    contents.on('did-navigate',onCommit)
    contents.on('did-navigate-in-page',onInPage)
    try{
      if('view' in target){
        this.#endFind(target)
        this.#invalidateInputSnapshot()
      }else target.snapshot=undefined
      this.#dispatchPageOperation(contents,operation)
      const until=performance.now()+NAVIGATION_LOAD_MS
      while(current()&&performance.now()<until){
        if(!loading()&&(kind==='stop'||committed!==undefined)){
          if(kind==='stop'){
            if(!valid())return unknown()
            if('win' in target)target.documentId=randomUUID()
            else{
              this.#invalidate(target)
              target.loading=false
              target.url=(httpURL(contents.getURL())??projectPage(contents.getURL(),request.projectId))?.href??''
              target.ready=!!target.url&&!target.error
              this.#emitCurrent()
            }
          }else if(committed!==target.documentId||committed===request.target.documentId||
            history.getActiveIndex()!==index||contents.getURL()!==expected||!target.ready)return unknown()
          return inputResult(request,'applied','Действие выполнено.',target)
        }
        await delay(25)
      }
      return unknown()
    }catch{return unknown()}
    finally{
      contents.off('did-navigate',onCommit)
      contents.off('did-navigate-in-page',onInPage)
    }
  }

  async #applyNavigation(request: BrowserInputRequest & BrowserNavigationToolInput,
    { authorize, signal }: ActionAuthority): Promise<BrowserInputResult> {
    const rejected = () => inputResult(request, 'rejected', 'Навигация Pi завершена или действие отменено.')
    const stale = () => inputResult(request, 'stale_ref', 'Вкладка изменилась. Получите новый browser_tabs.')
    const context = this.#browserContext(request)
    if (!context?.layout.canNavigate) return inputResult(request, 'rejected', 'Откройте видимую панель браузера текущего чата.')
    const { layout, tab } = context
    const { project } = layout
    if (tab.id !== request.target.tabId || tab.documentId !== request.target.documentId) return stale()
    const operation = request.operation
    let url: URL | null = null
    let destination: Tab | undefined
    if (operation.kind === 'navigate' || operation.kind === 'tab-new') {
      url = browserNavigationUrl(operation.url)
      if (!url || (operation.kind === 'tab-new' && project.tabs.length >= MAX_BROWSER_TABS)) {
        return inputResult(request, 'rejected', 'Проверьте адрес страницы и количество вкладок.')
      }
    } else if ('tabId' in operation) {
      destination = project.tabs.find(candidate => candidate.id === operation.tabId)
      if (!destination || destination.view.webContents.isDestroyed()) return stale()
    } else return this.#applyPageOperation(request,operation,{authorize,signal},tab)
    const revision = this.#revision
    const destinationDocumentId = destination?.documentId
    try { if (!await deadline(authorize())) return rejected() }
    catch { return rejected() }
    if (signal?.aborted) return rejected()
    if (this.#revision !== revision || this.#browserContext(request)?.tab !== tab || tab.documentId !== request.target.documentId ||
        (destination && (!project.tabs.includes(destination) || destination.documentId !== destinationDocumentId ||
          destination.view.webContents.isDestroyed()))) return stale()
    this.#screenshotRef = null
    if (operation.kind === 'tab-select' && destination) {
      this.#activate(project, destination)
      this.#emitCurrent()
      return inputResult(request, 'applied', 'Вкладка выбрана.',this.#browserContext(request)?.tab)
    }
    if (operation.kind === 'tab-close' && destination) {
      this.#closeTab(project, destination, true)
      this.#emitCurrent()
      return inputResult(request, 'applied', 'Вкладка закрыта.',this.#browserContext(request)?.tab)
    }
    if (!url) return rejected()
    return this.#loadPage(request, project, operation.kind === 'navigate' ? tab : this.#newTab(project), url, signal)
  }

  async #loadPage(request: BrowserInputRequest, project: ProjectBrowser, tab: Tab, url: URL, signal?: AbortSignal): Promise<BrowserInputResult> {
    const active: ActiveNavigation = { tab, origin: url.origin, blocked: false }
    const unknown = () => inputResult(request, 'unknown', 'Результат перехода неизвестен. Проверьте вкладку перед новым действием.')
    this.#activate(project, tab)
    this.#activeNavigation = active
    const contents = tab.view.webContents
    const previousUrl = tab.ready && !tab.loading ? httpURL(contents.getURL())?.href : undefined
    const stopped = Promise.withResolvers<void>()
    let navigationDocumentId = tab.documentId
    let committed = false
    let committedDocumentId: string | undefined
    const current = () => !contents.isDestroyed() && !active.blocked && this.#activeNavigation === active &&
      !signal?.aborted && this.#browserContext(request)?.tab === tab && httpURL(contents.getURL())?.origin === url.origin
    const onAbort = () => this.#cancelNavigation()
    const onStart = (event: { isMainFrame: boolean; isSameDocument: boolean }) => {
      if (event.isMainFrame && !event.isSameDocument && this.#activeNavigation === active) navigationDocumentId = tab.documentId
    }
    const onCommit = (_event: Event, address: string) => {
      committed = true
      committedDocumentId = httpURL(address)?.origin === url.origin ? tab.documentId : undefined
    }
    const onInPage = (event: Event, address: string, isMainFrame: boolean) => {
      if (isMainFrame && committedDocumentId !== undefined) onCommit(event, address)
    }
    contents.on('did-start-navigation', onStart)
    contents.on('did-navigate', onCommit)
    contents.on('did-navigate-in-page', onInPage)
    contents.on('did-stop-loading', stopped.resolve)
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      this.#beginNavigation(tab, url.href)
      navigationDocumentId = tab.documentId
      this.#emitCurrent()
      let limited = false
      try {
        await deadline(contents.loadURL(url.href).then(() => {
          if (tab.loading || contents.isLoadingMainFrame()) return stopped.promise
        }), NAVIGATION_LOAD_MS)
      } catch {
        // Electron defers isolated-world scripts until loading stops. Preserve the committed DOM.
        if (!current() || committedDocumentId !== tab.documentId) return unknown()
        limited = true
        if (tab.loading || contents.isLoadingMainFrame()) {
          contents.stop()
          if (tab.loading || contents.isLoadingMainFrame()) await deadline(stopped.promise, 1500)
        }
        if (!tab.ready) {
          const hasDocument = await deadline(this.#execute(tab, 'Boolean(document.body?.firstElementChild)'), 1500)
          if (hasDocument !== true || !current() || committedDocumentId !== tab.documentId) return unknown()
          tab.ready = true
        }
      }
      if (!current() || this.#visibleScope(request) !== tab) return unknown()
      this.#activeNavigation = null
      return inputResult(request, 'applied', limited
        ? 'Страница открыта и доступна этому чату. Загрузка оставшихся ресурсов остановлена по тайм-ауту.'
        : 'Страница открыта и доступна этому чату.',tab)
    } catch {
      return unknown()
    } finally {
      signal?.removeEventListener('abort', onAbort)
      if (this.#activeNavigation === active) this.#cancelNavigation()
      if (!contents.isDestroyed()) {
        // A stopped provisional load can leave the prior document displayed in the tab.
        if (previousUrl && !active.blocked && !committed && !tab.ready && tab.documentId === navigationDocumentId &&
            contents.isLoadingMainFrame()) await deadline(stopped.promise, 1500).catch(() => undefined)
        if (!contents.isDestroyed() && previousUrl && !active.blocked && !committed && !tab.ready &&
            tab.documentId === navigationDocumentId && !contents.isLoadingMainFrame() && contents.getURL() === previousUrl) {
          tab.url = previousUrl
          tab.loading = false
          tab.ready = true
          tab.error = null
        }
      }
      if (!contents.isDestroyed()) {
        contents.off('did-start-navigation', onStart)
        contents.off('did-navigate', onCommit)
        contents.off('did-navigate-in-page', onInPage)
        contents.off('did-stop-loading', stopped.resolve)
      }
      this.#emitCurrent()
    }
  }

  #cancelNavigation(): void {
    const active = this.#activeNavigation
    this.#activeNavigation = null
    if (active && !active.tab.view.webContents.isDestroyed()) active.tab.view.webContents.stop()
  }

  #visibleTab(layout: Layout): Tab | null {
    if (this.#closed || this.window.isDestroyed() || !this.window.isVisible() || this.window.isMinimized() ||
        this.#actualBounds === null) return null
    const tab = this.#activeTab(layout.project)
    // A new tab has a visible shell placeholder and no native document to paint yet.
    return tab !== null && this.#attached === tab.view && !tab.view.webContents.isDestroyed() &&
      (tab.view.getVisible() || (!tab.url && !tab.ready && !tab.loading))
      ? tab
      : null
  }

  #reportVisibleScope(visible = true): void {
    const layout = this.#layout
    const scope = visible && layout?.canNavigate && layout.conversationId && this.#visibleTab(layout)
      ? { projectId: layout.project.id, conversationId: layout.conversationId }
      : null
    const previous = this.#visibleScopeReported
    if (previous?.projectId === scope?.projectId && previous?.conversationId === scope?.conversationId) return
    this.#visibleScopeReported = scope
    this.onVisibleScope?.(scope)
  }

  #visibleScope(request:BrowserInputScope,target?:import('../../../packages/contracts/browser').BrowserTabTarget):Tab|null {
    const tab=this.#browserContext(request,target)?.tab??null
    return tab !== null && tab.ready && !tab.loading && !tab.view.webContents.isLoadingMainFrame() ? tab : null
  }

  #browserContext(request:BrowserInputScope,target?:import('../../../packages/contracts/browser').BrowserTabTarget):{layout:Layout;tab:Tab}|null{
    const layout=this.#layout
    if(!layout||layout.conversationId!==request.conversationId)return null
    const tab=this.#sessions.visible(request,layout.project,this.#visibleTab(layout),target)
    return tab?{layout,tab}:null
  }

  #tabAddress(tab: Tab): string {
    const contents = tab.view.webContents
    if (contents.isDestroyed()) return ''
    const raw=tab.pending?tab.url:contents.getURL()
    const address = httpURL(raw)??projectPage(raw)
    if (!address) return ''
    address.search = ''
    address.hash = ''
    return address.href.length <= 2048 ? address.href : `${address.origin}/`
  }

  #tabs(request: BrowserObserveRequest): Extract<BrowserObservation,{kind:'tabs'}> {
    const context = this.#browserContext(request)
    if (!context) throw new Error('Откройте видимую панель браузера текущего чата.')
    const { layout, tab } = context
    const available = layout.project.tabs.filter(item => !item.view.webContents.isDestroyed())
    const listed = available.slice(0, MAX_BROWSER_TABS)
    if (!listed.includes(tab)) listed[MAX_BROWSER_TABS - 1] = tab
    const contents=tab.view.webContents
    return { kind: 'tabs', tabId: tab.id, documentId: tab.documentId,
      loading:contents.isLoading()||contents.isLoadingMainFrame(),
      canGoBack:contents.navigationHistory.canGoBack(),canGoForward:contents.navigationHistory.canGoForward(),
      tabs: listed.map(item => ({
      id: item.id, title: caption(item.view.webContents.getTitle(), 120)||item.saved?.entries[item.saved.index]?.title||'', url: this.#tabAddress(item),
    })) }
  }

  #observeTarget(request:BrowserObserveRequest):Tab{
    if(!request.target)throw Error('Сначала запросите вкладки текущего чата.')
    const tab=this.#visibleScope(request,request.target)
    if (tab === null) throw captureError('BRW-311')
    return tab
  }

  #metadata(tab: Tab): DocumentInfo {
    const raw=tab.view.webContents.getURL()
    const address = httpURL(raw)??projectPage(raw)
    if (address === null) throw new Error('На вкладке нет открытой веб-страницы.')
    address.search = ''
    address.hash = ''
    return {
      url: address.href.length <= 2048 ? address.href : `${address.origin}/`,
      title: caption(tab.view.webContents.getTitle(), 200),
      documentId: tab.documentId,
    }
  }

  #execute(tab: Tab, code: string): Promise<unknown> {
    return deadline(tab.view.webContents.executeJavaScriptInIsolatedWorld(BROWSER_WORLD, [{ code }]))
  }

  async #snapshot(tab: Tab, metadata: DocumentInfo, find?: string): Promise<SnapshotObservation> {
    const snapshotId = randomUUID()
    const result = await this.#execute(tab, browserDocumentCode({
      kind: 'snapshot', snapshotId, find, includeTargets: this.#layout?.canControl === true,
    }))
    return { kind: 'snapshot', ...metadata, tabId: tab.id, snapshotId, ...decodeSnapshot(result) }
  }

  /** One path for user annotation and agent receipts. No frame pixels escape before protection.
   * OpenCode's per-view capture coordinator owns frame subscriptions while an image is pending. */
  async #screenshot(tab:Tab,metadata:DocumentInfo,bounds:BrowserBounds,source?:AbortSignal,picking=false):
      Promise<{shot:BrowserScreenshotObservation;masks:BrowserBounds[];targets:MarkTarget[]}>{
    if(this.#capture)throw captureError('BRW-312')
    if(undrawable(this.window)||this.#attached!==tab.view||!tab.view.getVisible())throw captureError('BRW-307')
    const contents=tab.view.webContents,controller=new AbortController()
    const signal=source?AbortSignal.any([controller.signal,source]):controller.signal
    this.#capture=controller
    try{
      return await framesFor(contents)(signal,async stop=>{
        const current=()=>{
          if(stop.aborted||signal.aborted||this.#closed||contents.isDestroyed()||tab.documentId!==metadata.documentId||
            this.#actualBounds!==bounds||this.#attached!==tab.view||undrawable(this.window))throw captureError('BRW-309')
        }
        let sheet:string|undefined
        const unshield=async()=>{
          const key=sheet
          if(key===undefined||contents.isDestroyed())return
          sheet=undefined
          try{await contents.removeInsertedCSS(key)}
          catch{if(tab.documentId===metadata.documentId&&!stop.aborted)throw captureError('BRW-313')}
        }
        // Never leave embeds invisible if a compositor or isolated-world request hangs.
        const release=()=>{void unshield().catch(()=>{})}
        stop.addEventListener('abort',release,{once:true})
        try{
          current()
          // The shield does not remove frames or touch their document. Two paints let Chromium
          // commit it. The native bitmap is independently masked before any resize or publication.
          sheet=await contents.insertCSS(maskCss,{cssOrigin:'user'});current()
          // Sample candidate geometry in the same isolated-world invocation on each side of
          // capture. No extra IPC for selection; discard a moving element rather than guess.
          const probe=async(wait:boolean)=>{
            const guard=protectionCode(true,wait)
            const script=picking?'Promise.resolve('+guard+').then(plan=>({plan,targets:plan.deny?[]:'+
              browserDocumentCode({kind:'picker'})+'}))':guard
            const result=await this.#execute(tab,script)
            current()
            if(!picking)return {plan:checkedPlan(result),targets:[] as MarkTarget[]}
            if(!result||typeof result!=='object'||!('plan'in result)||!('targets'in result)||
              !Array.isArray(result.targets)||result.targets.length>MAX_SNAPSHOT_ITEMS||!result.targets.every(validMarkTarget))throw captureError('BRW-313')
            return {plan:checkedPlan(result.plan),targets:result.targets as MarkTarget[]}
          }
          const {plan,targets:candidates}=await probe(true)
          const rect={x:0,y:0,width:bounds.width,height:bounds.height}
          let image=await contents.capturePage(rect,{stayHidden:true,stayAwake:true});current()
          const after=await probe(false)
          confirmPlan(plan,after.plan)
          const ids=new Set(after.targets.map(t=>JSON.stringify(t)))
          const targets=candidates.filter(t=>ids.has(JSON.stringify(t))&&!maskIntersects(t.box,plan.masks))
          if(image.isEmpty())throw captureError('BRW-312')
          const size=image.getSize(1),scale=captureScale(size)
          if(plan.masks.length){
            const data=redactBitmap(image.toBitmap({scaleFactor:1}),size,plan.masks)
            image=nativeImage.createFromBitmap(data,{...size,scaleFactor:1})
            if(image.isEmpty())throw captureError('BRW-313')
          }
          if(scale<1)image=image.resize({width:Math.max(1,Math.floor(size.width*scale)),height:Math.max(1,Math.floor(size.height*scale))})
          let png=image.toPNG({scaleFactor:1})
          for(let pass=0;!pngFits(png,MAX_CAPTURE_BYTES)&&pass<3;pass++){
            const size=image.getSize(1)
            image=image.resize({width:Math.max(1,Math.floor(size.width*.72)),height:Math.max(1,Math.floor(size.height*.72))})
            png=image.toPNG({scaleFactor:1})
          }
          if(!pngFits(png,MAX_CAPTURE_BYTES))throw captureError('BRW-315')
          current()
          const shot:BrowserScreenshotObservation={kind:'screenshot',...metadata,tabId:tab.id,screenshotId:randomUUID(),
            width:png.readUInt32BE(16),height:png.readUInt32BE(20),imageBase64:png.toString('base64'),
            ...(plan.masks.length?{maskedRegions:plan.masks.length}:{})}
          return {shot,masks:plan.masks,targets}
        }finally{
          stop.removeEventListener('abort',release)
          await unshield()
        }
      })
    }catch(error){throw captureError(captureIssue(error)??'BRW-312')}
    finally{if(this.#capture===controller)this.#capture=null}
  }

  #state(project: ProjectBrowser): BrowserState {
    const tabs: BrowserTabState[] = project.tabs.map((tab) => {
      const contents = tab.view.webContents
      const live = !contents.isDestroyed()
      return {
        id: tab.id, documentId:tab.documentId,
        url: tab.url,
        title: live ? caption(contents.getTitle(), 4096)||tab.saved?.entries[tab.saved.index]?.title||'' : '',
        zoom:live?Math.round((contents.getZoomFactor?.()??1)*100):100,device:tab.device??'auto',matches:tab.matches,
        loading: tab.loading,
        canGoBack: live && contents.navigationHistory.canGoBack(),
        canGoForward: live && contents.navigationHistory.canGoForward(),
        error: tab.error,
      }
    })
    return {
      projectId: project.id, conversationId:this.#layout?.project===project?this.#layout.conversationId:null,tabs,activeTabId:project.activeTabId,
      history:project.recent,canReopen:project.closed.length>0,saveFailed:project.saveFailed,download:project.download,
      agentActivity: this.#activity?.project === project ? this.#activity.kind : undefined, picking:this.picker.currentId,
    }
  }

  #emitCurrent(): void {
    if (!this.#closed && !this.window.isDestroyed() && this.#layout !== null) this.#emit(this.#layout.project)
  }

  #emit(project: ProjectBrowser): BrowserState {
    const state = this.#state(project)
    this.onState(state)
    return state
  }
}
