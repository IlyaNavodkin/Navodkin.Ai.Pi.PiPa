// A test double of Electron's operating-system boundary. Does not create an OS window or service.
import {EventEmitter} from 'node:events'
import {fixturePng} from './browser-capture-png.mjs'
const noop=()=>{}
export const Menu={},clipboard={},dialog={}
export const app=new EventEmitter()
export const shell={beeps:0,beep(){this.beeps++}}
export const session={fromPartition:()=>Object.assign(new EventEmitter(),{getSpellCheckerLanguages:()=>['ru','en-US'],setPermissionCheckHandler:noop,setPermissionRequestHandler:noop,
  setDevicePermissionHandler:noop,setDisplayMediaRequestHandler:noop})}
export class Notification extends EventEmitter{
  static supported=true
  static instances=[]
  static isSupported(){return this.supported}
  constructor(options){super();this.options=options}
  show(){Notification.instances.push(this)}
  close(){this.emit('close')}
}
const png=({width,height})=>({getSize:()=>({width,height}),isEmpty:()=>false,crop:png,resize:png,toBitmap:()=>Buffer.alloc(width*height*4,223),toPNG:()=>fixturePng(width,height)})
export const nativeImage={createFromBitmap(data,size){this.lastBitmap=data;return png(size)},createFromBuffer:b=>png({width:b.readUInt32BE(16),height:b.readUInt32BE(20)})}
class Contents extends EventEmitter{
  navigationHistory={canGoBack:()=>false,canGoForward:()=>false}
  getURL(){return this.url??''}
  getTitle(){return 'Docs'}
  getZoomFactor(){return 1}
  setWindowOpenHandler(){}
  sendInputEvent(event){this.emit('before-mouse-event',{},event)}
  focus(){}
  close(){this.destroyed=true}
  isDestroyed(){return !!this.destroyed}
  isLoadingMainFrame(){return false}
  async loadURL(url){
    this.url=url
    this.emit('did-start-navigation',{url,isMainFrame:true,isSameDocument:false})
    this.emit('did-navigate',{},url)
    this.emit('dom-ready')
    this.emit('did-stop-loading')
  }
  styles=new Set()
  subscriptions=0
  captures=0
  async insertCSS(css,options){this.styleOptions=options;const key=Symbol();this.styles.add(key);return key}
  async removeInsertedCSS(key){this.styles.delete(key)}
  beginFrameSubscription(){this.subscriptions++}
  endFrameSubscription(){this.subscriptions--}
  async executeJavaScriptInIsolatedWorld(_id,[{code}]){
    if(code.includes('inspectProtectedDocument')){
      this.probes=(this.probes??0)+1
      const geometry={width:360,height:200,scrollX:0,scrollY:0,masks:this.masks??[]}
      const plan=this.block?{deny:'auth'}:this.onProbe?.(geometry)??geometry
      if(code.includes('targets:plan.deny'))return {plan,targets:this.targets??[{role:'heading',box:{x:500,y:500,width:5000,height:2000}}]}
      return plan
    }
    if(this.targets)return this.targets
    return [{role:'heading',box:{x:500,y:500,width:5000,height:2000}}]
  }
  async capturePage(rect,options){this.captures++;this.options=options;this.started?.resolve();await this.barrier?.promise;return png(rect)}
}
export class WebContentsView{
  webContents=new Contents()
  setVisible(v){this.visible=v}
  getVisible(){return this.visible}
  setBounds(bounds){this.bounds=bounds}
}
export class FakeWindow extends EventEmitter{
  actions=[]
  webContents={isDestroyed:()=>false,send:(channel,event)=>this.actions.push({channel,...event})}
  contentView={addChildView:view=>this.view=view,removeChildView:()=>this.view=null}
  getContentSize(){return [1200,900]}
  isDestroyed(){return false}
  isVisible(){return true}
  isFocused(){return this.focused===true}
  isMinimized(){return !!this.minimized}
  restore(){this.minimized=false}
  show(){this.shown=true}
  focus(){this.focused=true}
}
