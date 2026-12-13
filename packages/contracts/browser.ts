import {isBrowserMark,type BrowserMark} from './browser-picker'
import {isProjectPathShape,isProjectFileSegment} from './files'
import {isBrowserDevice, projectPage, zoomSteps, type BrowserDevice, type BrowserVisit} from './browser-workspace'
export interface BrowserBounds { x: number; y: number; width: number; height: number }

export interface BrowserTabState {
  zoom?:number;
  device?:BrowserDevice;
  matches?:{query:string;active:number;total:number};
  documentId?:string;
  id: string;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  error?: string | null;
}

export interface BrowserState {
  history?:BrowserVisit[];
  canReopen?:boolean;
  saveFailed?:boolean;
  download?:{name:string;status:'running'|'completed'|'cancelled'|'interrupted'};
  picking?:string;
  projectId: string;
  conversationId?:string|null;
  tabs: BrowserTabState[];
  activeTabId: string | null;
  agentActivity?: 'reading' | 'acting';
}

export type BrowserCommand =
  | { type: 'layout'; projectId: string | null; conversationId: string | null; bounds: BrowserBounds | null;
      canNavigate?: boolean; canControl?: boolean; boundsOnly?: boolean }
  | { type: 'navigate'; projectId: string; url: string }
  | ({type:'annotation.open';url:string}&BrowserInputScope&BrowserTabTarget)
  | { type:'find';projectId:string;tabId:string;query:string;direction?:'next'|'previous' }
  | { type:'zoom';projectId:string;percent:number }
  | { type:'device';projectId:string;tabId?:string;device:BrowserDevice }
  | { type:'tab.restore'|'history.clear';projectId:string }
  | { type:'open.html';projectId:string }
  | { type:'site.clear';projectId:string;origin:string }
  | { type: 'back' | 'forward' | 'reload' | 'stop' | 'tab.new'; projectId: string }
  | { type: 'page.menu'; projectId:string; tabId:string }
  | { type: 'tab.select' | 'tab.close'; projectId: string; tabId: string };

export type BrowserObserveKind = 'snapshot' | 'screenshot' | 'tabs' | 'files' | 'diagnostic';
export const MAX_BROWSER_FILE_BYTES=5*1024*1024
export const MAX_BROWSER_FILES=8
export function browserFileSegments(value:unknown):string[]|undefined{
  if(typeof value!=='string')return
  const parts=value.split(/[\\/]/)
  return isProjectPathShape(parts)&&parts.every(isProjectFileSegment)?parts:undefined
}
export type BrowserDownload={
  source?:'capture'
  id:string;name:string;mime:string;bytes:number
  status:'running'|'completed'|'interrupted'|'cancelled'|'too_large'|'unavailable'
  sha256?:string
}
export type BrowserFilesObservation=BrowserTabTarget & {kind:'files';files:BrowserDownload[]}
export type ScreenshotOptions={vision:boolean}&(
  | {mode:'viewport'|'full'}
  | {mode:'region';clip:BrowserBounds}
  | {mode:'element';snapshotId:string;ref:string}
  | {mode:'element';selector:string}
)
export function isScreenshotOptions(value:unknown):value is ScreenshotOptions{
  if(!record(value)||typeof value.vision!=='boolean')return false
  const count=Object.keys(value).length
  if(value.mode==='viewport'||value.mode==='full')return count===2
  if(value.mode==='element'){
    if(count===3)return typeof value.selector==='string'&&value.selector.length<=512&&!!value.selector.trim()
    return count===4&&identity(value.snapshotId)&&typeof value.ref==='string'&&/^e[1-9][0-9]{0,2}$/.test(value.ref)
  }
  const clip=value.clip
  return value.mode==='region'&&count===3&&record(clip)&&Object.keys(clip).length===4&&
    ['x','y','width','height'].every(key=>{
      const n=clip[key]
      return typeof n==='number'&&Number.isSafeInteger(n)&&n>=(key==='x'||key==='y'?0:1)&&n<=1000000
    })
}
export type ScreenshotFrame=Omit<HeadlessFrame,'pageId'|'nextX'|'nextY'>&{mode:ScreenshotOptions['mode'];background:boolean}
/** One offscreen page per Work turn. Coordinates are CSS pixels in the document. */
export interface HeadlessRequest {
  url?:string; pageId?:string; viewportWidth?:number; viewportHeight?:number
  x?:number; y?:number; width?:number; height?:number
  vision:boolean
}
export interface HeadlessFrame {
  pageId:string;viewportWidth:number;viewportHeight:number;pageWidth:number;pageHeight:number
  clip:BrowserBounds;nextX?:number;nextY?:number
  elements:Array<BrowserBounds&{role:string;name:string}>
  delivery:'text-only'|'model'
}

export function isHeadlessRequest(raw:unknown):raw is HeadlessRequest{
  if(!record(raw)||typeof raw.vision!=='boolean'||Object.keys(raw).some(key=>
    !['url','pageId','viewportWidth','viewportHeight','x','y','width','height','vision'].includes(key)))return false
  const range=(value:unknown,min:number,max:number)=>value===undefined||
    typeof value==='number'&&Number.isInteger(value)&&value>=min&&value<=max
  return (identity(raw.pageId)?raw.url===undefined&&raw.viewportWidth===undefined&&raw.viewportHeight===undefined:
    raw.pageId===undefined&&!!browserNavigationUrl(raw.url)&&range(raw.viewportWidth,320,3840)&&range(raw.viewportHeight,240,2160))&&
    range(raw.x,0,1000000)&&range(raw.y,0,1000000)&&range(raw.width,1,1600)&&range(raw.height,1,1200)
}
export const MAX_BROWSER_FIND = 180;
export function isBrowserFindText(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_BROWSER_FIND && value.trim().length > 0 &&
    !/[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]/.test(value);
}

export interface BrowserObserveRequest {
  diagnostic?:import('./browser-diagnostics').DiagnosticRequest
  /** Set by the broker for offscreen element refs, never supplied by a tool. */
  allowInput?:boolean;
  headless?:HeadlessRequest;
  screenshot?:ScreenshotOptions;
  type: BrowserObserveKind;
  projectId: string;
  conversationId: string;
  /** Core tools only, after current turn/navigation authorization. */
  mayOpen?:true;
  target?:BrowserTabTarget;
  /** Literal filter applied before the snapshot item limit. */
  find?:string;
  /** Set by the Core broker, not by the renderer or Pi tool arguments. */
  turnId?:string;
  captureCallKey?:string;
}

interface BrowserDocument {
  userRevision?: number;
  url: string;
  title: string;
  documentId: string;
}

export type BrowserOption={label:string;value:string;selected:boolean;disabled:boolean}
export type BrowserItem={role:string;name:string;ref?:string;checked?:boolean;options?:BrowserOption[];moreOptions?:true}
export function formState(item:unknown):Partial<BrowserItem>{
  if(!record(item))return {}
  if(item.role==='checkbox'&&typeof item.checked==='boolean')return {checked:item.checked}
  if(item.role!=='combobox'||!Array.isArray(item.options)||item.options.length>32)return {}
  const options:BrowserOption[]=[]
  for(const entry of item.options){
    if(!record(entry)||typeof entry.value!=='string'||entry.value.length>256||typeof entry.label!=='string'||
      entry.label.length>180||typeof entry.selected!=='boolean'||typeof entry.disabled!=='boolean')return {}
    const {value,label,selected,disabled}=entry
    options.push({value,label,selected,disabled})
  }
  return {options,...(item.moreOptions===true?{moreOptions:true}:{})}
}
type BrowserSnapshotObservation = BrowserDocument & {
  truncated?: boolean;
  kind: 'snapshot'; tabId?: string; snapshotId?: string; empty?:true; items: BrowserItem[];
};

export interface BrowserScreenshotObservation extends BrowserDocument, BrowserPointerTarget {
  frame?:ScreenshotFrame;
  headless?:HeadlessFrame;
  maskedRegions?:number;
  kind: 'screenshot';
  /** Private Desktop→Core frame. Only image-capable sessions get PNG content. */
  imageBase64?:string;
  captureId?:string;
  width: number;
  height: number;
}

export interface BrowserTabSummary { id: string; title: string; url: string }

export interface BrowserTabsObservation extends BrowserTabTarget {
  userRevision?: number;
  loading?: boolean;
  canGoBack?: boolean;
  canGoForward?: boolean;
  kind: 'tabs';
  tabs: BrowserTabSummary[];
}

export type BrowserObservation = BrowserSnapshotObservation | BrowserScreenshotObservation | BrowserTabsObservation | BrowserFilesObservation | import('./browser-diagnostics').DiagnosticObservation;

export type BrowserObserveReply = { ok: true; result: BrowserObservation } | { ok: false; error: string };

export interface BrowserObserveCall { id: string; request: BrowserObserveRequest }
export interface BrowserObserveResult { id: string; reply: BrowserObserveReply }

export const MAX_BROWSER_FILL = 512;
export const MAX_BROWSER_SCROLL_DELTA = 1200;
export const MAX_BROWSER_POINTER_COORDINATE = 16_383;
export const MIN_BROWSER_DRAG_POINTS = 2;
export const MAX_BROWSER_DRAG_POINTS = 32;
export const BROWSER_PRESS_KEYS = ['Enter', 'Escape', 'ArrowUp', 'ArrowDown'] as const;
// Includes up to eight 4096-character UTF-8 project paths, never file contents.
export const MAX_BROWSER_REQUEST_BYTES = 128 * 1024;
export const MAX_BROWSER_TABS = 32;
export const MAX_BROWSER_TAB_TITLE_LENGTH = 200;
export const MAX_BROWSER_URL_LENGTH = 2048;
export const MAX_ANNOTATION_NOTE = 800;
export const MAX_ANNOTATION_QUOTE = 500;

export interface BrowserTabTarget {
  tabId: string;
  documentId: string;
}

export function isBrowserTabTarget(value:unknown):value is BrowserTabTarget{
  if(!value||typeof value!=='object'||Array.isArray(value))return false
  const {tabId,documentId}=value as Record<string,unknown>
  return identity(tabId)&&identity(documentId)
}

export interface BrowserInputTarget extends BrowserTabTarget {
  snapshotId: string;
  ref: string;
}

export interface BrowserPointerTarget extends BrowserTabTarget {
  screenshotId: string;
}

export interface BrowserPoint { x: number; y: number }
export type BrowserPointerOperation = ({ kind: 'click-at' } & BrowserPoint) | { kind: 'drag'; points: BrowserPoint[] };

export type BrowserPressKey = typeof BROWSER_PRESS_KEYS[number];
export type BrowserInputOperation = { kind: 'click' } | { kind: 'fill'; text: string } | { kind: 'press'; key: BrowserPressKey }
  | { kind:'upload'|'drop';paths:string[] }
  | { kind:'hover' } | { kind:'check';checked:boolean } | { kind:'select';value:string };
export type BrowserScrollOperation = { kind: 'scroll'; deltaY: number };

export type BrowserPageOperation =
  | { kind: 'back' | 'forward' | 'stop' }
  | { kind: 'reload'; ignoreCache?: boolean };

export type BrowserNavigationOperation =
  | BrowserPageOperation
  | { kind: 'navigate'; url: string }
  | { kind: 'tab-new'; url: string }
  | { kind: 'tab-select'; tabId: string }
  | { kind: 'tab-close'; tabId: string };

export interface BrowserElementToolInput { type: 'input'; target: BrowserInputTarget; operation: BrowserInputOperation }
export interface BrowserNavigationToolInput { type: 'input'; target: BrowserTabTarget; operation: BrowserNavigationOperation }
export interface BrowserScrollToolInput { type: 'input'; target: BrowserTabTarget; operation: BrowserScrollOperation }
export interface BrowserPointerToolInput { type: 'input'; target: BrowserPointerTarget; operation: BrowserPointerOperation }
export interface BrowserSaveToolInput { type:'input';target:BrowserTabTarget;operation:{kind:'files-get';fileId:string;path:string} }
export type BrowserToolInput = BrowserElementToolInput | BrowserNavigationToolInput | BrowserScrollToolInput | BrowserPointerToolInput | BrowserSaveToolInput;

export interface BrowserInputScope { projectId: string; conversationId: string }

export type BrowserInputRequest = BrowserToolInput & BrowserInputScope & { actionId: string;turnId?:string;capturePng?:string };

export type BrowserInputOutcome = 'applied' | 'rejected' | 'stale_ref' | 'unknown';

export interface BrowserInputResult {
  kind: 'input'; actionId: string; outcome: BrowserInputOutcome; message: string;
  /** Committed visible destination. Never supplied for an unknown, rejected or non-navigation action. */
  nextTarget?: BrowserTabTarget;
}

export type BrowserInputReply = { ok: true; result: BrowserInputResult } | { ok: false; error: string };


export interface BrowserAnnotationRequest extends BrowserInputScope { note: string }

export interface BrowserAnnotation extends BrowserDocument, BrowserInputScope {
  /** Explicit choice for this crop only. Old entries and unchecked marks are text-only. */
  sendImage?:true;
  tabId: string;
  note: string;
  quote?: string;
  mark?:BrowserMark;
}

function identity(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36 && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
}

function validBounds(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const { x, y, width, height } = value as Record<string, unknown>;
  return [x, y, width, height].every(item => typeof item === 'number' && Number.isInteger(item) && item >= 0 && item <= 16384)
    && typeof width === 'number' && width > 0 && typeof height === 'number' && height > 0;
}

export function browserNavigationUrl(value: unknown): URL | null {
  if (typeof value !== 'string' || value.length > MAX_BROWSER_URL_LENGTH || !value.isWellFormed() ||
      /[\u0000-\u0020\u007f-\u009f\u202a-\u202e\u2066-\u2069\\]/i.test(value)) return null;
  const authority = /^https?:\/\/([^/?#]+)/i.exec(value)?.[1];
  if (!authority || authority.includes('@')) return null;
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password &&
      url.href.length <= MAX_BROWSER_URL_LENGTH ? url : null;
  } catch { return null; }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isBrowserInputScope(value: unknown): value is BrowserInputScope {
  return record(value) && identity(value.projectId) && identity(value.conversationId);
}

function inputFields(value: unknown) {
  if (!record(value) || value.type !== 'input' || !record(value.target) || !record(value.operation) ||
      !identity(value.target.tabId) || !identity(value.target.documentId)) return;
  return { target: value.target, operation: value.operation };
}

export function isBrowserNavigationInput<T>(value: T): value is T & BrowserNavigationToolInput {
  const fields = inputFields(value);
  if (!fields || Object.keys(fields.target).length !== 2) return false;
  const { kind, url, tabId } = fields.operation;
  const count = Object.keys(fields.operation).length;
  switch (kind) {
    case 'back': case 'forward': case 'stop': return count === 1;
    case 'reload': return count === 1 || (count === 2 && typeof fields.operation.ignoreCache === 'boolean');
    case 'navigate': case 'tab-new': return count === 2 && browserNavigationUrl(url) !== null;
    case 'tab-select': case 'tab-close': return count === 2 && identity(tabId);
    default: return false;
  }
}

export function isBrowserScrollInput<T>(value: T): value is T & BrowserScrollToolInput {
  const fields = inputFields(value);
  if (!fields || Object.keys(fields.target).length !== 2 || Object.keys(fields.operation).length !== 2) return false;
  const { kind, deltaY } = fields.operation;
  return kind === 'scroll' && typeof deltaY === 'number' && Number.isSafeInteger(deltaY) &&
    deltaY !== 0 && Math.abs(deltaY) <= MAX_BROWSER_SCROLL_DELTA;
}

function pixel(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_BROWSER_POINTER_COORDINATE;
}

function point(value: unknown): value is BrowserPoint {
  return record(value) && Object.keys(value).length === 2 && Object.hasOwn(value, 'x') && Object.hasOwn(value, 'y') &&
    pixel(value.x) && pixel(value.y);
}

export function isBrowserPointerInput<T>(value: T): value is T & BrowserPointerToolInput {
  const fields = inputFields(value);
  if (!fields) return false;
  const { target, operation } = fields;
  if (Object.keys(target).length !== 3 || !['tabId', 'documentId', 'screenshotId'].every(name => Object.hasOwn(target, name)) ||
      !identity(target.screenshotId) || !Object.hasOwn(operation, 'kind')) return false;
  if (operation.kind === 'click-at') {
    return Object.keys(operation).length === 3 && Object.hasOwn(operation, 'x') && Object.hasOwn(operation, 'y') &&
      pixel(operation.x) && pixel(operation.y);
  }
  const { points } = operation;
  return operation.kind === 'drag' && Object.keys(operation).length === 2 && Object.hasOwn(operation, 'points') &&
    Array.isArray(points) && points.length >= MIN_BROWSER_DRAG_POINTS && points.length <= MAX_BROWSER_DRAG_POINTS &&
    Array.from(points).every(point);
}

export function isBrowserSaveInput<T>(value:T):value is T & BrowserSaveToolInput{
  const fields=inputFields(value)
  return !!fields&&Object.keys(fields.target).length===2&&Object.keys(fields.operation).length===3&&
    fields.operation.kind==='files-get'&&identity(fields.operation.fileId)&&!!browserFileSegments(fields.operation.path)
}

export function isBrowserToolInput(value: unknown): value is BrowserToolInput {
  if(isBrowserSaveInput(value))return true
  if (isBrowserNavigationInput(value) || isBrowserScrollInput(value) || isBrowserPointerInput(value)) return true;
  const fields = inputFields(value);
  if (!fields) return false;
  const { target, operation } = fields;
  if (Object.keys(target).length !== 4 || !identity(target.snapshotId) ||
      typeof target.ref !== 'string' || !/^e[1-9][0-9]{0,2}$/.test(target.ref)) return false;
  if (operation.kind === 'click'||operation.kind==='hover') return Object.keys(operation).length === 1;
  if(operation.kind==='upload'||operation.kind==='drop'){
    const paths=operation.paths
    return Object.keys(operation).length===2&&Array.isArray(paths)&&paths.length>0&&paths.length<=MAX_BROWSER_FILES&&
      Array.from(paths).every(path=>!!browserFileSegments(path))
  }
  if(operation.kind==='check')return Object.keys(operation).length===2&&typeof operation.checked==='boolean'
  if(operation.kind==='select')return Object.keys(operation).length===2&&typeof operation.value==='string'&&operation.value.length<=256
  if (operation.kind === 'press') return Object.keys(operation).length === 2 && BROWSER_PRESS_KEYS.some(key => key === operation.key);
  return operation.kind === 'fill' && Object.keys(operation).length === 2 &&
    typeof operation.text === 'string' && operation.text.length <= MAX_BROWSER_FILL && !/[\u0000-\u0008\u000B-\u001F]/.test(operation.text);
}

// Adapted from OpenCode Desktop rpc.ts navigate/Tab response: return the confirmed
// target with the successful action so a second list operation isn't necessary.
export function confirmedBrowserTarget(request:BrowserToolInput,outcome:BrowserInputOutcome,value:unknown):BrowserTabTarget|undefined{
  if(outcome!=='applied'||!isBrowserNavigationInput(request)||!isBrowserTabTarget(value)||Object.keys(value).length!==2)return
  const {tabId,documentId}=value;
  const operation=request.operation;
  if(operation.kind!=='tab-select'&&operation.kind!=='tab-new'&&operation.kind!=='tab-close'&&
    (tabId!==request.target.tabId||documentId===request.target.documentId))return
  if(operation.kind==='tab-select'&&tabId!==operation.tabId)return
  if(operation.kind==='tab-new'&&tabId===request.target.tabId)return
  if(operation.kind==='tab-close'&&tabId===operation.tabId)return
  return {tabId,documentId}
}

export function isBrowserAnnotationRequest(value: unknown): value is BrowserAnnotationRequest {
  if (!value || typeof value !== 'object') return false;
  const fields = value as Record<string, unknown>;
  return identity(fields.projectId) && identity(fields.conversationId) && typeof fields.note === 'string' &&
    fields.note.length <= MAX_ANNOTATION_NOTE && fields.note.trim().length > 0 && !fields.note.includes('\0');
}

export function isBrowserAnnotation(value: unknown): value is BrowserAnnotation {
  // A visual reference can stand alone. A plain page note still needs nonempty text.
  if(!record(value))return false;
  const fields:Record<string,unknown>=value;
  if(!isBrowserAnnotationRequest(value)&&!(fields.note===''&&isBrowserMark(fields.mark)&&
      identity(fields.projectId)&&identity(fields.conversationId)))return false;
  if(fields.mark!==undefined&&(!isBrowserMark(fields.mark)||fields.quote!==undefined))return false;
  if(fields.sendImage!==undefined&&(fields.sendImage!==true||!fields.mark))return false;
  if (!identity(fields.tabId) || !identity(fields.documentId) || typeof fields.url !== 'string' || fields.url.length > 2048 ||
      typeof fields.title !== 'string' || fields.title.length > 200 ||
      (fields.quote !== undefined && (typeof fields.quote !== 'string' || fields.quote.length > MAX_ANNOTATION_QUOTE))) return false;
  try {
    const url = new URL(fields.url);
    return (url.protocol === 'http:' || url.protocol === 'https:' || (typeof fields.projectId==='string'&&!!projectPage(fields.url,fields.projectId))) &&
      !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}

export function isBrowserCommand(value: unknown): value is BrowserCommand {
  if (!value || typeof value !== 'object') return false;
  const command = value as Record<string, unknown>;
  if (command.type === 'layout') {
    return (command.projectId === null || identity(command.projectId)) &&
      (command.conversationId === null || identity(command.conversationId)) &&
      (command.boundsOnly === undefined || typeof command.boundsOnly === 'boolean') &&
      (command.canNavigate === undefined || typeof command.canNavigate === 'boolean') &&
      (command.canControl === undefined || typeof command.canControl === 'boolean') &&
      (command.bounds === null || (identity(command.projectId) && validBounds(command.bounds)));
  }
  if (!identity(command.projectId)) return false;
  switch (command.type) {
    case 'annotation.open':{
      if(Object.keys(command).length!==6||!identity(command.conversationId)||!identity(command.tabId)||
        !identity(command.documentId)||typeof command.url!=='string'||command.url.length>2048)return false
      const source=projectPage(command.url,command.projectId)??browserNavigationUrl(command.url)
      return !!source&&!source.search&&!source.hash
    }
    case 'tab.restore': case 'history.clear': case 'open.html': return true;
    case 'site.clear': return typeof command.origin==='string'&&browserNavigationUrl(command.origin)?.origin===command.origin;
    case 'find': return identity(command.tabId)&&typeof command.query==='string'&&command.query.length<=512&&
      (command.direction===undefined||command.direction==='previous'||command.direction==='next');
    case 'zoom': return typeof command.percent==='number'&&zoomSteps.includes(command.percent);
    case 'device': return (command.tabId===undefined||identity(command.tabId)) && isBrowserDevice(command.device);
    case 'navigate':
      return typeof command.url === 'string' && command.url.length > 0 && command.url.length <= MAX_BROWSER_URL_LENGTH;
    case 'back': case 'forward': case 'reload': case 'stop': case 'tab.new': return true;
    case 'page.menu': case 'tab.select': case 'tab.close': return identity(command.tabId);
    default: return false;
  }
}
