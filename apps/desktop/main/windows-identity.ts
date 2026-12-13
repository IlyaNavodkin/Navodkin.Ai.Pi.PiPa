import {app,shell} from 'electron'
import {existsSync,mkdirSync} from 'node:fs'
import {dirname,join} from 'node:path'

// Electron also writes a shortcut using the executable's ProductName on first
// notification. The unbranded development runtime must never claim Pi Pa's ID.
export const windowsAppId=app.isPackaged?'PiPa.Desktop':'PiPa.Workspace'
export const activator='FC3ACAE4-6C22-4CB8-85F4-93E6B1C123CD'

export function registerWindowsIdentity(programs=join(app.getPath('appData'),'Microsoft','Windows','Start Menu','Programs')){
  if(!app.isPackaged)throw Error('The source runtime cannot register a Pi Pa shortcut')
  const shortcut=join(programs,'Pi Pa.lnk')
  const previous=existsSync(shortcut)?shell.readShortcutLink(shortcut):undefined
  if(previous && previous.appUserModelId!==windowsAppId)throw Error('Pi Pa shortcut belongs to another application')
  const target=process.execPath
  const args=''
  const icon=target
  if(previous?.target===target&&previous.args===args&&previous.icon===icon&&previous.iconIndex===0)return shortcut
  mkdirSync(programs,{recursive:true})
  const ok=shell.writeShortcutLink(shortcut,previous?'update':'create',{
    target,args,cwd:dirname(target),icon,iconIndex:0,description:'Pi Pa',
    appUserModelId:windowsAppId,toastActivatorClsid:activator
  })
  if(!ok)throw Error('Windows could not register the Pi Pa shortcut')
  return shortcut
}
