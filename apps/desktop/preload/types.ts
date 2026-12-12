import type {PickCommand,PickReply} from '../../../packages/contracts/browser-picker'
import type {BrowserCapture,BrowserCaptureScope} from '../../../packages/contracts/browser-capture'
import type {SkillRevealCommand} from '../../../packages/contracts/skill-reveal'
import type { DesktopBridge } from '../../../packages/contracts'
import type { BrowserAnnotation, BrowserAnnotationRequest, BrowserCommand, BrowserState, BrowserInputScope } from '../../../packages/contracts/browser'
import type { WorkflowRunExportRequest, WorkflowRunExportResult } from './workflow-run-export'
import type { DefinitionExportRequest, JsonExportResult } from './json-export'
import type { ProfileBackupActionResult } from './profile-backup'
import type { ArtifactExportRequest, ArtifactExportResult } from '../../../packages/contracts/artifacts'
import type { TerminalCommand, TerminalEvent, TerminalResult } from '../../../packages/contracts/terminal'

export interface DesktopWindowBridge extends DesktopBridge {
  components():Promise<import('../main/components').ComponentReport>
  setNoticePrefs(prefs:import('../../../packages/contracts/notices').NoticePrefs):Promise<void>
  onNotice(listener:(event:import('../../../packages/contracts/notices').NoticePresentation)=>void):()=>void
  readonly platform:string
  setTitlebarTheme(scheme:'light'|'dark'):Promise<void>
  setInterfaceLocale(locale:'ru'|'en'):Promise<void>
  copyMessageText(text:string):Promise<boolean>
  revealSkill(selection:SkillRevealCommand):Promise<boolean>
  openMessageLink(url: string, locale: 'ru' | 'en'): Promise<boolean>
  onFailure(listener: (message: string) => void): () => void
  setBrowserOwner(scope:BrowserInputScope|null):Promise<void>
  onRevealBrowser(listener:(scope:BrowserInputScope)=>void):()=>void
  browser(command: BrowserCommand): Promise<BrowserState | null>
  readBrowserCapture(scope:BrowserCaptureScope):Promise<{capture:BrowserCapture;bytes:Uint8Array}|null>
  pickBrowser(command:PickCommand):Promise<PickReply>
  annotateBrowser(request: BrowserAnnotationRequest): Promise<BrowserAnnotation>
  onBrowserShortcut(listener:(event: {projectId:string;conversationId:string|null;action:import('../../../packages/contracts/browser-workspace').BrowserShortcut})=>void):()=>void
  onBrowserState(listener: (state: BrowserState) => void): () => void
  terminal(command: TerminalCommand): Promise<TerminalResult>
  onTerminalEvent(listener: (event: TerminalEvent) => void): () => void
  exportWorkflowRun(request: WorkflowRunExportRequest): Promise<WorkflowRunExportResult>
  exportDefinition(request: DefinitionExportRequest): Promise<JsonExportResult>
  exportArtifact(request: ArtifactExportRequest): Promise<ArtifactExportResult>
  backupProfile(locale?: 'ru' | 'en'): Promise<ProfileBackupActionResult>
  restoreProfile(locale?: 'ru' | 'en'): Promise<ProfileBackupActionResult>
  openRestoredProfile(): Promise<boolean>
}
