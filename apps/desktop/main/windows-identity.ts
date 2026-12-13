import {app,shell} from 'electron'
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs'
import {dirname,join} from 'node:path'

// PiPa.Workspace may already belong to an Electron.lnk installed by a dev runtime.
// Windows resolves the toast attribution from this shortcut, independently of the payload.
export const windowsAppId='PiPa.Desktop'
const activator='FC3ACAE4-6C22-4CB8-85F4-93E6B1C123CD'

function developmentIcon(){
  const path=join(app.getPath('userData'),'pi-pa.ico')
  const png=readFileSync(join(__dirname,'../renderer/pi-pa.png'))
  // One 256x256 PNG resource. Zero width and height in ICONDIRENTRY mean 256.
  const header=Buffer.alloc(22)
  header.writeUInt16LE(1,2)
  header.writeUInt16LE(1,4)
  header.writeUInt16LE(1,10)
  header.writeUInt16LE(32,12)
  header.writeUInt32LE(png.length,14)
  header.writeUInt32LE(header.length,18)
  const ico=Buffer.concat([header,png])
  if(!existsSync(path)||!readFileSync(path).equals(ico))writeFileSync(path,ico)
  return path
}

export function registerWindowsIdentity(programs=join(app.getPath('appData'),'Microsoft','Windows','Start Menu','Programs')){
  const shortcut=join(programs,'Pi Pa.lnk')
  const previous=existsSync(shortcut)?shell.readShortcutLink(shortcut):undefined
  if(previous && previous.appUserModelId!==windowsAppId)throw Error('Pi Pa shortcut belongs to another application')
  const target=process.execPath
  const args=app.isPackaged?'':'"'+app.getAppPath()+'"'
  const icon=app.isPackaged?target:developmentIcon()
  if(previous?.target===target&&previous.args===args&&previous.icon===icon&&previous.iconIndex===0)return shortcut
  mkdirSync(programs,{recursive:true})
  const ok=shell.writeShortcutLink(shortcut,previous?'update':'create',{
    target,args,cwd:dirname(target),icon,iconIndex:0,description:'Pi Pa',
    appUserModelId:windowsAppId,toastActivatorClsid:activator
  })
  if(!ok)throw Error('Windows could not register the Pi Pa shortcut')
  return shortcut
}
