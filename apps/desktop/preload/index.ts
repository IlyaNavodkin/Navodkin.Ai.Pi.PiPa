import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { DesktopWindowBridge } from './types'

const bridge: DesktopWindowBridge = {
  components: () => ipcRenderer.invoke('pipa:components'),
  setNoticePrefs:prefs=>ipcRenderer.invoke('pipa:notice-prefs',prefs),
  onNotice:listener=>{
    const onNotice=(_event:IpcRendererEvent,event:Parameters<typeof listener>[0])=>listener(event)
    ipcRenderer.on('pipa:notice',onNotice)
    return ()=>{ipcRenderer.removeListener('pipa:notice',onNotice)}
  },
  platform:process.platform,
  setTitlebarTheme:scheme=>ipcRenderer.invoke('pipa:titlebar-theme',scheme),
  setInterfaceLocale: locale=>ipcRenderer.invoke('pipa:interface-locale',locale),
  request: (request) => ipcRenderer.invoke('pipa:request', request),
  copyMessageText:text=>ipcRenderer.invoke('pipa:copy-message-text',text),
  revealSkill:selection=>ipcRenderer.invoke('pipa:skill-reveal',selection),
  openMessageLink: (url, locale) => ipcRenderer.invoke('pipa:message-link', url, locale),
  selectProject: (locale, folderName) => ipcRenderer.invoke('pipa:select-project', locale, folderName),
  exportWorkflowRun: (request) => ipcRenderer.invoke('pipa:workflow-run-export', request),
  exportDefinition: (request) => ipcRenderer.invoke('pipa:definition-export', request),
  exportArtifact: (request) => ipcRenderer.invoke('pipa:artifact-export', request),
  backupProfile: (locale) => ipcRenderer.invoke('pipa:profile.backup', locale),
  restoreProfile: (locale) => ipcRenderer.invoke('pipa:profile.restore', locale),
  openRestoredProfile: () => ipcRenderer.invoke('pipa:profile.open-restored'),
  setBrowserOwner:scope=>ipcRenderer.invoke('pipa:browser-owner',scope),
  onRevealBrowser:listener=>{
    const handle=(_event:IpcRendererEvent,scope:Parameters<typeof listener>[0])=>listener(scope)
    ipcRenderer.on('pipa:browser-reveal',handle)
    return ()=>{ipcRenderer.removeListener('pipa:browser-reveal',handle)}
  },
  browser: (command) => ipcRenderer.invoke('pipa:browser', command),
  terminal: (command) => ipcRenderer.invoke('pipa:terminal', command),
  readBrowserCapture:scope=>ipcRenderer.invoke('pipa:browser-capture',scope),
  pickBrowser:command=>ipcRenderer.invoke('pipa:browser-pick',command),
  annotateBrowser: (request) => ipcRenderer.invoke('pipa:browser-annotation', request),
  onBrowserShortcut:listener=>{
    const handler=(_event:IpcRendererEvent,value:Parameters<typeof listener>[0])=>listener(value)
    ipcRenderer.on('pipa:browser-shortcut',handler)
    return ()=>{ipcRenderer.removeListener('pipa:browser-shortcut',handler)}
  },
  onBrowserState: (listener) => {
    const handler = (_event: IpcRendererEvent, state: Parameters<typeof listener>[0]) => listener(state)
    ipcRenderer.on('pipa:browser-state', handler)
    return () => { ipcRenderer.removeListener('pipa:browser-state', handler) }
  },
  onTerminalEvent: (listener) => {
    const handler = (_event: IpcRendererEvent, payload: Parameters<typeof listener>[0]) => listener(payload)
    ipcRenderer.on('pipa:terminal-event', handler)
    return () => { ipcRenderer.removeListener('pipa:terminal-event', handler) }
  },
  onEvent: (listener) => {
    const handler = (_event: IpcRendererEvent, payload: Parameters<typeof listener>[0]) => listener(payload)
    ipcRenderer.on('pipa:event', handler)
    return () => { ipcRenderer.removeListener('pipa:event', handler) }
  },
  onFailure: (listener) => {
    const handler = (_event: IpcRendererEvent, message: string) => listener(message)
    ipcRenderer.on('pipa:failure', handler)
    return () => { ipcRenderer.removeListener('pipa:failure', handler) }
  },
}

contextBridge.exposeInMainWorld('piPa', bridge)
