import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {endProfiles} from './browser-diagnostic-profile'
import {inspectComponents} from './components'
import {endHeaps} from './browser-diagnostic-heap'
import {captureIssue} from '../../../packages/contracts/capture-status'
import {validPick} from '../../../packages/contracts/browser-picker'
import {MAX_ANNOTATION_NOTE} from '../../../packages/contracts/browser'
import {windowsAppId,registerWindowsIdentity,activator} from './windows-identity'
import {nativeNotices} from './notifications'
import {validNoticePrefs} from '../../../packages/contracts/notices'
import {attachEditMenu} from './edit-menu'
import { existsSync, mkdirSync } from 'node:fs'
import {lstat,mkdir,realpath} from 'node:fs/promises'
import {validFolderName} from '../../../packages/contracts'
import {isBrowserCaptureScope,MAX_BROWSER_CAPTURE_BYTES} from '../../../packages/contracts/browser-capture'
import {decodeCapturePng} from '../../../packages/core/browser-captures'
import {isSkillReveal} from '../../../packages/contracts/skill-reveal'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { BrowserDesktop } from './browser-desktop'
import { protocol, app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeTheme, shell, type IpcMainInvokeEvent } from 'electron'
import { isDesktopRequest } from '../../../packages/contracts'
import { messageWebLink } from '../../../packages/contracts/message-links'
import { isArtifactExportRequest } from '../../../packages/contracts/artifacts'
import { isBrowserAnnotationRequest, isBrowserCommand, isBrowserInputScope } from '../../../packages/contracts/browser'
import { CoreClient } from './core-client'
import { BrowserRuntime } from './browser-runtime'
import { BrowserOwnerBoot } from './browser-owner-boot'
import { exportWorkflowRun, isWorkflowRunExportRequest } from './workflow-run-export'
import { exportDefinition, isDefinitionExportRequest } from './definition-export'
import { exportArtifact } from './artifact-export'
import { backupProfile, incompleteRestoreMarker, restoredProfileFlag, restoreProfile } from './profile-backup'

protocol.registerSchemesAsPrivileged([{scheme:'pipa-project',privileges:{standard:true,secure:true,supportFetchAPI:true,corsEnabled:true}}])
if(process.platform==='win32'){
  app.setAppUserModelId(windowsAppId)
  if(app.isPackaged)app.setToastActivatorCLSID(activator)
}
const restoreArg = process.argv.indexOf(restoredProfileFlag)
const profile = restoreArg >= 0 ? process.argv[restoreArg + 1] : process.env.PIPA_PROFILE_DIR
if (restoreArg >= 0 && !profile) throw new Error('The restored profile path is missing')
if (profile !== undefined) {
  if (!isAbsolute(profile)) throw new Error('PIPA_PROFILE_DIR must be an absolute path')
  if (existsSync(join(profile, incompleteRestoreMarker))) throw new Error('This pi-pa profile has an incomplete restore')
  if (restoreArg < 0) mkdirSync(profile, { recursive: true })
  else if (!existsSync(join(profile, 'state.sqlite'))) throw new Error('The restored profile has no database')
  app.setPath('userData', profile)
}

const rendererFile = join(__dirname, '../renderer/index.html')
const rendererUrl = pathToFileURL(rendererFile).href
let mainWindow: BrowserWindow | null = null
let core: CoreClient | null = null
let closing = false

function assertMainFrame(event: IpcMainInvokeEvent): BrowserWindow {
  const frame = event.senderFrame
  if (
    mainWindow === null ||
    event.sender !== mainWindow.webContents ||
    frame === null ||
    frame.parent !== null ||
    frame.url !== rendererUrl
  ) {
    throw new Error('Недопустимый источник IPC.')
  }
  return mainWindow
}

function titleBarOverlay(dark:boolean) {
  return {height:39, color:dark?'#1a1b1e':'#ffffff', symbolColor:dark?'#f3f3f5':'#151619'}
}

async function userRegion(): Promise<string> {
  const country = app.getLocaleCountryCode()
  if (/^[A-Z]{2}$/i.test(country)) return country
  // Windows can report the global locale en-001 even with a specific home region.
  if (process.platform === 'win32' && process.env.SystemRoot) {
    try {
      const { stdout } = await promisify(execFile)(join(process.env.SystemRoot, 'System32', 'reg.exe'),
        ['query', 'HKCU\\Control Panel\\International\\Geo', '/v', 'Name'],
        { windowsHide: true, timeout: 800 })
      const region = stdout.match(/\bREG_SZ\s+([A-Z]{2})\s*$/i)?.[1]
      if (region) return region
    } catch { /* Optional decoration. The OS may disallow registry queries. */ }
  }
  return app.getSystemLocale().match(/-([a-z]{2})$/i)?.[1] ?? ''
}

async function openWindow(): Promise<void> {
  // The display name must not migrate existing pi-pa profiles.
  const profilePath = app.getPath('userData')
  app.setName('Pi Pa')
  if(app.getPath('userData')!==profilePath)app.setPath('userData',profilePath)
  if(process.platform==='win32'&&app.isPackaged&&!profile){
    try{registerWindowsIdentity()}
    catch{console.warn('Windows could not register Pi Pa as the notification sender.')}
  }
  Menu.setApplicationMenu(null)
  const window = new BrowserWindow({
    title: 'Pi Pa',
    titleBarStyle: 'hidden',
    ...(process.platform==='darwin'
      ? {titleBarOverlay:true,trafficLightPosition:{x:14,y:12}}
      : {titleBarOverlay:titleBarOverlay(nativeTheme.shouldUseDarkColors)}),
    icon: join(__dirname, '../renderer/pi-pa.png'),
    width: 1340,
    height: 820,
    minWidth: 480,
    minHeight: 470,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#171717' : '#fafafa',
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      additionalArguments: ['--pipa-region=' + await userRegion()],
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: true,
    },
  })

  mainWindow = window
  ipcMain.handle('pipa:titlebar-theme',(event,scheme:unknown)=>{
    assertMainFrame(event)
    if(process.platform!=='darwin' && (scheme==='dark'||scheme==='light')) {
      window.setTitleBarOverlay(titleBarOverlay(scheme==='dark'))
    }
  })
  let editLocale:'ru'|'en'='en';
  attachEditMenu(window,rendererUrl,()=>editLocale);
  const notices=nativeNotices(window,()=>editLocale,projectId=>core?.reportFault('APP-003',projectId))
  ipcMain.handle('pipa:notice-prefs',(event,prefs:unknown)=>{
    assertMainFrame(event)
    if(!validNoticePrefs(prefs))throw Error('Invalid notification settings')
    notices.configure(prefs)
  })
  ipcMain.handle('pipa:interface-locale',(event,locale:unknown)=>{
    assertMainFrame(event);
    if(locale==='ru'||locale==='en')editLocale=locale;
  });
  const projectRoot = async (projectId:string) => {
    if (!core || closing) throw new Error('Core unavailable')
    return (await core.request({ type: 'project.resolveRoot', projectId })).root
  }
  const desktop=new BrowserDesktop(window,projectRoot)
  const browser = new BrowserRuntime(window, state => {
    if (!window.isDestroyed()) window.webContents.send('pipa:browser-state', state)
  }, scope => core?.setWorkflowBrowserScope(scope),(code,projectId)=>core?.reportFault(code,projectId),desktop,()=>editLocale)
  const browserBoot=new BrowserOwnerBoot()
  let browserShellReady = false
  const clearBrowserShell = () => {
    browserShellReady = false
    browserBoot.reset()
    browser.clearLayout()
  }
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => event.preventDefault())
  window.webContents.on('did-start-navigation', event => {
    if (event.isMainFrame && !event.isSameDocument) clearBrowserShell()
  })
  window.webContents.on('did-navigate', (_event, url) => { browserShellReady = url === rendererUrl })
  window.webContents.on('render-process-gone', ()=>{clearBrowserShell();core?.reportFault('APP-002')})
  window.on('close', clearBrowserShell)
  window.on('closed', () => { browser.close(); mainWindow = null })
  window.once('ready-to-show', () => window.show())

  core = new CoreClient(
    join(__dirname, '../../../packages/core/index.js'),
    app.getPath('userData'),
    (event) => {
      if(event.type==='turn'&&event.turn.status!=='running'){
        endProfiles(event.turn.id)
        endHeaps(event.turn.id)
        desktop.headless.end(event.turn.id)
      }
      mainWindow?.webContents.send('pipa:event',event)
    },
    (message) => {desktop.headless.close();mainWindow?.webContents.send('pipa:failure', message)},
    async (request,signal)=>{
      signal.throwIfAborted()
      if(!browserShellReady||closing)throw Error('Браузер пока недоступен.')
      if(!browser.picker.busy&&!browser.readyFor(request)&&request.mayOpen&&request.type!=='screenshot'&&window.isVisible()&&!window.isMinimized())
        await browserBoot.show(request,signal,()=>browser.readyFor(request),scope=>window.webContents.send('pipa:browser-reveal',scope))
      signal.throwIfAborted()
      return browser.observe(request,signal)
    },
    (request, authorize, signal) => browser.input(request, authorize, signal),
    notice=>notices.receive(notice),
  )

  ipcMain.handle('pipa:components', event => {
    assertMainFrame(event)
    return inspectComponents(app.getAppPath(), app.isPackaged)
  })
  ipcMain.handle('pipa:request', (event, request: unknown) => {
    assertMainFrame(event)
    if (!isDesktopRequest(request)) throw new Error('Некорректная команда.')
    if (core === null) throw new Error('Ядро pi-pa недоступно.')
    if(request.type==='memory.report')return core.request(request).then(report=>{
      const metrics=app.getAppMetrics()
      return {...report,ramBytes:metrics.reduce((sum,m)=>sum+m.memory.workingSetSize*1024,0),processes:metrics.length}
    })
    if(request.type==='turn.send'&&request.annotations?.some(a=>a.mark)){
      const images=browser.picker.frames(request.annotations)
      return core.request({type:'browser.annotation.send',request,images})
    }
    return core.request(request)
  })

  ipcMain.handle('pipa:browser-owner',(event,scope:unknown)=>{
    assertMainFrame(event)
    if(!browserShellReady||closing)return
    if(scope!==null&&(!isBrowserInputScope(scope)||Object.keys(scope).length!==2))throw Error('Некорректный владелец браузера.')
    if(browserBoot.select(scope as import('../../../packages/contracts/browser').BrowserInputScope|null))browser.clearLayout()
  })
  ipcMain.handle('pipa:browser', (event, command: unknown) => {
    assertMainFrame(event)
    if (!isBrowserCommand(command)) throw new Error('Некорректная команда браузера.')
    if (!browserShellReady || closing) return null
    if(command.type==='open.html'||command.type==='site.clear')return browser.desktopAction(command)
    const state=browser.handle(command)
    if(command.type==='layout'&&command.bounds&&command.projectId&&command.conversationId&&state?.activeTabId)
      browserBoot.seen({projectId:command.projectId,conversationId:command.conversationId})
    // Commands already push a complete state once. Only layout has a first-paint return value.
    return command.type==='layout'?state:null
  })

  ipcMain.handle('pipa:browser-pick',(event,command:unknown)=>{
    assertMainFrame(event)
    if(!browserShellReady||closing||!validPick(command,MAX_ANNOTATION_NOTE))throw Error('Выбор недоступен.')
    return browser.pick(command).catch(error=>{
      const code=captureIssue(error)
      if(code)core?.reportFault(code,command.projectId)
      throw error
    })
  })

  ipcMain.handle('pipa:skill-reveal',async(event,selection:unknown)=>{
    const parent=assertMainFrame(event)
    if(!isSkillReveal(selection)||!core||closing)return false
    try{
      const reply=await core.request({type:'skill.reveal.path',...selection})
      if(reply.kind!=='skill_reveal_path'||!isAbsolute(reply.directory)||parent!==mainWindow||closing)return false
      const [facts,canonical]=await Promise.all([lstat(reply.directory),realpath(reply.directory)])
      if(!facts.isDirectory()||facts.isSymbolicLink()||canonical!==reply.directory)return false
      return await shell.openPath(canonical)===''
    }catch{return false}
  })

  ipcMain.handle('pipa:browser-capture',async(event,scope:unknown)=>{
    const parent=assertMainFrame(event)
    if(!core||closing||!isBrowserCaptureScope(scope)||Object.keys(scope).length!==4)return null
    try{
      const {id,projectId,conversationId,turnId}=scope
      const {capture,base64}=await core.request({type:'browser.capture.bytes',id,projectId,conversationId,turnId})
      if(closing||parent!==mainWindow||capture.id!==id||capture.projectId!==projectId||
        capture.conversationId!==conversationId||capture.turnId!==turnId||capture.mime!=='image/png'||
        capture.sizeBytes>MAX_BROWSER_CAPTURE_BYTES)return null
      const bytes=decodeCapturePng(base64,capture.width,capture.height)
      return bytes&&bytes.length===capture.sizeBytes?{capture,bytes:new Uint8Array(bytes)}:null
    }catch{return null}
  })

  ipcMain.handle('pipa:browser-annotation', (event, request: unknown) => {
    assertMainFrame(event)
    if (!isBrowserAnnotationRequest(request)) throw new Error('Проверьте текст аннотации.')
    return browser.annotation(request)
  })

  ipcMain.handle('pipa:copy-message-text',(event,value:unknown)=>{
    const parent=assertMainFrame(event)
    if(closing||!parent.isFocused()||typeof value!=='string'||value.length>128*1024||!value.isWellFormed())return false
    clipboard.writeText(value)
    return true
  })
  let confirmingMessageLink = false
  ipcMain.handle('pipa:message-link', async (event, raw: unknown, locale: unknown) => {
    const parent = assertMainFrame(event)
    const href = messageWebLink(raw)
    if (!href || confirmingMessageLink || closing || (locale !== 'ru' && locale !== 'en')) return false
    const ru = locale === 'ru'
    confirmingMessageLink = true
    try {
      const answer = await dialog.showMessageBox(parent, {
        type: 'question', message: ru ? 'Открыть ссылку во внешнем браузере?' : 'Open this link in your browser?',
        detail: href, buttons: ru ? ['Отмена', 'Открыть'] : ['Cancel', 'Open'], defaultId: 0, cancelId: 0, noLink: true,
      })
      if (answer.response !== 1 || parent !== mainWindow || parent.isDestroyed() || closing) return false
      await shell.openExternal(href)
      return true
    } finally { confirmingMessageLink = false }
  })

  ipcMain.handle('pipa:select-project', async (event, locale: unknown, folderName: unknown) => {
    const parent = assertMainFrame(event)
    if (locale !== undefined && locale !== 'ru' && locale !== 'en') throw new Error('Invalid interface language.')
    if (folderName !== undefined) {
      if (!validFolderName(folderName)) throw new Error('Invalid project folder name.')
      const english = locale === 'en'
      const result = await dialog.showOpenDialog(parent, {
        title: english ? 'Choose where to create ' + folderName : 'Где создать папку «' + folderName + '»?',
        buttonLabel: english ? 'Create here' : 'Создать здесь',
        properties: ['openDirectory'],
      })
      if (result.canceled || !result.filePaths[0]) return null
      const root = join(result.filePaths[0], folderName)
      try { await mkdir(root) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new Error(english ? 'That name is taken. Open the existing folder or choose another name.' :
            'Это имя занято. Откройте существующую папку или выберите другое имя.')
        }
        throw error
      }
      return root
    }
    const result = await dialog.showOpenDialog(parent, {
      title: locale === 'en' ? 'Open project folder' : 'Открыть папку проекта',
      buttonLabel: locale === 'en' ? 'Open' : 'Открыть',
      properties: ['openDirectory'],
    })
    return result.canceled ? null : result.filePaths[0] ?? null
  })

  let exportingArtifact = false
  ipcMain.handle('pipa:workflow-run-export', async (event, request: unknown) => {
    const parent = assertMainFrame(event)
    const currentCore = core
    if (!isWorkflowRunExportRequest(request)) return { status: 'error', reason: 'invalid_snapshot' }
    if (!currentCore || closing) return { status: 'error', reason: 'unavailable' }
    if (exportingArtifact) return { status: 'error', reason: 'busy' }
    exportingArtifact = true
    try {
      return await exportWorkflowRun(parent, request,
        () => currentCore.request({ type: 'workflow.run.get', runId: request.runId }),
        () => !closing && parent === mainWindow && !parent.isDestroyed(),
        before => currentCore.request({ type: 'artifact.list', projectId: request.projectId, runId: request.runId, before }))
    } finally { exportingArtifact = false }
  })

  ipcMain.handle('pipa:definition-export', async (event, request: unknown) => {
    const parent = assertMainFrame(event)
    const currentCore = core
    if (!isDefinitionExportRequest(request)) return { status: 'error', reason: 'invalid_snapshot' }
    if (!currentCore || closing) return { status: 'error', reason: 'unavailable' }
    if (exportingArtifact) return { status: 'error', reason: 'busy' }
    exportingArtifact = true
    try {
      return await exportDefinition(parent, request,
        () => currentCore.request(request.kind === 'agent'
          ? { type: 'agent.list' } : { type: 'workflow.revision.get', revisionId: request.revisionId }),
        () => !closing && parent === mainWindow && !parent.isDestroyed())
    } finally { exportingArtifact = false }
  })

  ipcMain.handle('pipa:artifact-export', async (event, request: unknown) => {
    const parent = assertMainFrame(event)
    const currentCore = core
    if (!isArtifactExportRequest(request)) return { status: 'error', reason: 'invalid_snapshot' }
    if (!currentCore || closing) return { status: 'error', reason: 'unavailable' }
    if (exportingArtifact) return { status: 'error', reason: 'busy' }
    exportingArtifact = true
    const { projectId, artifactId } = request
    try {
      return await exportArtifact(parent, request,
        () => currentCore.request({ type: 'artifact.export.bytes', projectId, artifactId }),
        () => !closing && parent === mainWindow && !parent.isDestroyed())
    } finally { exportingArtifact = false }
  })

  let profileOperation = false
  let lastRestored: string | undefined
  const profileLifetime = new AbortController()
  window.once('closed', () => profileLifetime.abort())
  ipcMain.handle('pipa:profile.backup', async (event, language: unknown) => {
    const parent = assertMainFrame(event)
    const currentCore = core
    const locale = language === 'en' ? 'en' : 'ru'
    if (!currentCore || closing || profileOperation) return { status: 'error', message: locale === 'en'
      ? 'Wait for the current operation to finish.' : 'Дождитесь завершения текущей операции.' }
    profileOperation = true
    try { return await backupProfile(parent, currentCore, profileLifetime.signal, locale) }
    catch { return { status: 'error', message: locale === 'en' ? 'Could not prepare the backup.' : 'Не удалось подготовить резервную копию.' } }
    finally { profileOperation = false }
  })
  ipcMain.handle('pipa:profile.restore', async (event, language: unknown) => {
    const parent = assertMainFrame(event)
    const currentCore = core
    const locale = language === 'en' ? 'en' : 'ru'
    if (!currentCore || closing || profileOperation) return { status: 'error', message: locale === 'en'
      ? 'Wait for the current operation to finish.' : 'Дождитесь завершения текущей операции.' }
    profileOperation = true
    lastRestored = undefined
    try {
      const state = await currentCore.request({ type: 'workspace.diagnostics' })
      if (!('schemaVersion' in state)) throw new Error('Profile schema unavailable')
      const response = await restoreProfile(parent, state.schemaVersion, profileLifetime.signal, locale)
      if (response.status === 'restored') lastRestored = response.path
      return response
    } catch { return { status: 'error', message: locale === 'en' ? 'Could not restore the profile.' : 'Не удалось восстановить профиль.' } }
    finally { profileOperation = false }
  })
  ipcMain.handle('pipa:profile.open-restored', event => {
    assertMainFrame(event)
    if (!lastRestored || closing || profileOperation || !existsSync(join(lastRestored, 'state.sqlite')) ||
        existsSync(join(lastRestored, incompleteRestoreMarker))) return false
    const args = process.argv.slice(1)
    const previous = args.indexOf(restoredProfileFlag)
    if (previous >= 0) args.splice(previous, 2)
    app.relaunch({ args: [...args, restoredProfileFlag, lastRestored] })
    app.quit()
    return true
  })

  await window.loadFile(rendererFile)
}

if (app.requestSingleInstanceLock()) {
  app.on('second-instance', () => {
    if (mainWindow?.isMinimized()) mainWindow.restore()
    mainWindow?.focus()
  })
  app.on('before-quit', (event) => {
    if (core === null) return
    event.preventDefault()
    if (closing) return
    closing = true
    void Promise.allSettled([core?.close()]).then(() => {
      core = null
      app.quit()
    })
  })
  app.on('window-all-closed', () => app.quit())
  void app.whenReady().then(openWindow).catch(async () => {
    dialog.showErrorBox('Pi Pa', 'Не удалось открыть приложение.')
    await Promise.allSettled([core?.close()])
    app.exit(1)
  })
} else {
  app.quit()
}
