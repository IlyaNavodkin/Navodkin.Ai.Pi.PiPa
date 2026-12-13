// Checks the Windows sender separately from the toast's own title and image.
// Use a private Programs folder and intercept show() to avoid notifying real users.
const { _electron } = require('playwright-core')
const assert = require('node:assert/strict')
const { mkdtemp, rm } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { resolve, dirname, join } = require('node:path')
const packaged = process.argv[2] === '--app' ? resolve(process.argv[3]) : undefined
const repo = resolve(__dirname, '../..')
async function main(){
  if(process.platform !== 'win32')return
  const root=await mkdtemp(join(tmpdir(),'pi-pa-identity-'))
  let instance
  try{
    instance=await _electron.launch({executablePath:packaged??require('electron'),args:packaged?[]:[repo],
      cwd:packaged?dirname(packaged):repo,env:{...process.env,PIPA_PROFILE_DIR:join(root,'profile'),PI_OFFLINE:'1'}})
    await instance.firstWindow()
    const result=await instance.evaluate(({app,shell,Notification,BrowserWindow,nativeImage},root)=>{
      const load=process.getBuiltinModule('node:module').createRequire(app.getAppPath()+'/package.json')
      const {registerWindowsIdentity,windowsAppId}=load('./dist/apps/desktop/main/windows-identity.js')

      const file=app.isPackaged?registerWindowsIdentity(root):undefined
      const link=file?shell.readShortcutLink(file):undefined
      const window=BrowserWindow.getAllWindows()[0]
      const expected=nativeImage.createFromPath(load('node:path').join(app.getAppPath(),'dist/apps/desktop/renderer/pi-pa.png'))
      let payload
      // Electron exposes title after construction, but icon is a write-only option.
      // Capture the constructor parameters before showing any toast on this machine.
      const source=load.resolve('./dist/apps/desktop/main/notifications.js')
      const moduleLoad=process.getBuiltinModule('node:module').createRequire(source)
      class Probe extends Notification {
        static isSupported(){return true}
        constructor(options){
          super(options)
          const image=nativeImage.createFromPath(options.icon)
          payload={title:this.title,icon:!expected.isEmpty()&&image.toBitmap().equals(expected.toBitmap())}
        }
        show(){}
      }
      const api={}
      const run=load('node:vm').compileFunction(load('node:fs').readFileSync(source,'utf8'),['require','exports','__dirname'])
      run(name=>name==='electron'?{Notification:Probe}:moduleLoad(name),api,load('node:path').dirname(source))
      const queue=api.nativeNotices(window,()=> 'ru',()=>{})
      queue.configure({system:true,inApp:false,sound:false,questions:true,completed:true,issues:true})
      queue.receive({scope:'chat',kind:'completed',eventId:'local',projectId:'example',targetId:'test'})
      return {id:windowsAppId,activator:app.toastActivatorCLSID,name:app.getName(),file,link,payload}
    },root)
    assert.equal(result.name,'Pi Pa')
    if(packaged){
      assert.equal(result.file,join(root,'Pi Pa.lnk'))
      assert.equal(result.link.appUserModelId,'PiPa.Desktop')
      assert.equal(result.link.appUserModelId,result.id)
      assert.equal(result.link.toastActivatorClsid,result.activator)
      assert.equal(result.link.target,packaged)
      assert.equal(result.link.icon,packaged)
    }else{
      assert.equal(result.id,'PiPa.Workspace')
      assert.equal(result.file,undefined)
    }
    assert.deepEqual(result.payload,{title:'Pi Pa',icon:true})
    console.log('Windows sender, shortcut, notification name and logo verified.')
  }finally{
    await instance?.close()
    await rm(root,{recursive:true,force:true,maxRetries:4})
  }
}
main().catch(error=>{console.error(error);process.exitCode=1})
