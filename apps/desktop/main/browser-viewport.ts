// Adapted from OpenCode gui-plugins/src/browser/mobile-emulation.ts.
// Copyright (c) 2025 opencode, MIT. See THIRD_PARTY_NOTICES.md#opencode-mit.
import type {WebContents} from 'electron'
import {deviceDimensions,type BrowserDevice} from '../../../packages/contracts/browser-workspace'

// Electron's in-process debugger targets only this view. No debugging port.
export class BrowserViewport {
  private pending=Promise.resolve()
  private generation=0
  private touch?:boolean
  private key=''
  constructor(private contents:WebContents,private failed:()=>void){}

  resize(device:BrowserDevice,scale:number){
    const size=deviceDimensions(device)
    const mobile=device==='phone'||device==='tablet'
    const key=size ? [mobile,...size,scale].join('-') : 'auto'
    if(key===this.key||(!this.key&&device==='auto'))return
    this.key=key
    const generation=++this.generation
    this.pending=this.pending.then(async()=>{
      if(generation!==this.generation||this.contents.isDestroyed())return
      const cdp=this.contents.debugger
      if(!cdp.isAttached())cdp.attach()
      if(!size){
        this.touch=undefined
        await cdp.sendCommand('Emulation.clearDeviceMetricsOverride')
        cdp.detach()
        return
      }
      const [width,height]=size
      if(this.touch!==mobile){
        await cdp.sendCommand('Emulation.setTouchEmulationEnabled',mobile?{enabled:true,maxTouchPoints:5}:{enabled:false})
        this.touch=mobile
      }
      await cdp.sendCommand('Emulation.setDeviceMetricsOverride',{
        width,height,scale,mobile,deviceScaleFactor:0,dontSetVisibleSize:true,
        screenWidth:width,screenHeight:height
      })
    }).catch(()=>{
      if(this.contents.isDestroyed())return
      const cdp=this.contents.debugger
      this.touch=undefined
      if(cdp.isAttached())cdp.detach()
      if(this.generation===generation){this.key='';this.failed()}
    })
  }
}
