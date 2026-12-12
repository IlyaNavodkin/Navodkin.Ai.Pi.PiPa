import {projectPage} from '../../contracts/browser-workspace.js';
import {diagnosticOps,diagnosticTool,isDiagnosticRequest,type DiagnosticRequest} from '../../contracts/browser-diagnostics.js'
import {captureIssue,captureError,captureText} from '../../contracts/capture-status.js';
import {isCaptureCallKey,MAX_CAPTURE_WIDTH,MAX_CAPTURE_HEIGHT,MAX_BROWSER_CAPTURE_BYTES} from "../../contracts/browser-capture.js";
import {formState,isHeadlessRequest,isScreenshotOptions,type ScreenshotOptions,type HeadlessRequest,type HeadlessFrame} from "../../contracts/browser.js";
import {lstatSync} from 'node:fs';
import { createConnection } from "node:net";
import {
  browserNavigationUrl, confirmedBrowserTarget, isBrowserFindText, isBrowserNavigationInput, isBrowserToolInput, MAX_BROWSER_REQUEST_BYTES,
  MAX_BROWSER_TABS, MAX_BROWSER_TAB_TITLE_LENGTH,
  type BrowserInputOperation, type BrowserInputOutcome, type BrowserInputResult, type BrowserInputTarget,
  type BrowserNavigationOperation, type BrowserObservation, type BrowserObserveKind, type BrowserTabsObservation,
  type BrowserPointerOperation, type BrowserPointerTarget, type BrowserScrollOperation, type BrowserTabTarget, type BrowserToolInput,
} from "../../contracts/browser.js";

export interface BrowserConnection { endpoint: string; token: string }

export const browserEnvironment = {
  endpoint: "PI_PA_BROWSER_ENDPOINT", token: "PI_PA_BROWSER_TOKEN", input: "PI_PA_BROWSER_INPUT",
} as const;
export const browserToolNames = {
  snapshot:"browser_snapshot",find:"browser_find",wait:"browser_wait",screenshot:"browser_screenshot",headless:"browser_headless",
  ...Object.fromEntries(diagnosticOps.map(op=>[op,diagnosticTool(op)]))
} as const;
export const browserInputToolNames = {
  form:"browser_fill_form",
  hover:"browser_hover",check:"browser_check",select:"browser_select",
  click: "browser_click", fill: "browser_fill", press: "browser_press", scroll: "browser_scroll",
  clickAt: "browser_click_at", drag: "browser_drag",
} as const;
export const browserTabToolName = "browser_tabs";
export const browserFilesListName="browser_files_list"
export const browserFileToolNames={upload:'browser_files_upload',drop:'browser_files_drop',get:'browser_files_get'} as const
export const browserNavigationToolNames = {
  back: "browser_back", forward: "browser_forward", reload: "browser_reload", stop: "browser_stop",
  navigate: "browser_navigate", open: "browser_new_tab", select: "browser_select_tab", close: "browser_close_tab",
} as const;
export const browserIdPattern = "^[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$";
export const browserRefPattern = "^e[1-9][0-9]{0,2}$";

const browserId = new RegExp(browserIdPattern);
const browserRef = new RegExp(browserRefPattern);

const MAX_REPLY_BYTES = 8 * 1024 * 1024;
const OBSERVE_DEADLINE_MS = 8_000;
const INPUT_DEADLINE_MS = 36_000;
const NAVIGATION_DEADLINE_MS = 46_000;

class BrowserPipeError extends Error {
  readonly dispatched: boolean;

  constructor(message: string, dispatched: boolean) {
    super(message);
    this.dispatched = dispatched;
  }
}

export function isBrowserConnection(value: { endpoint?: string; token?: string }): value is BrowserConnection {
  if(typeof value.endpoint!=="string"||typeof value.token!=="string"||!/^[\w.-]{1,256}$/.test(value.token))return false;
  if(/^\\\\[.?]\\pipe\\[\w.-]{1,230}$/i.test(value.endpoint))return true;
  if(process.platform!=="linux"&&process.platform!=="darwin")return false;
  if(!/^\/tmp\/ppb-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-[a-zA-Z0-9]{6}\/view\.sock$/.test(value.endpoint))return false;
  try{
    const dir=lstatSync(value.endpoint.slice(0,-10)),socket=lstatSync(value.endpoint),uid=process.getuid?.();
    return dir.isDirectory()&&dir.uid===uid&&(dir.mode&0o077)===0&&socket.isSocket()&&socket.uid===uid&&(socket.mode&0o077)===0;
  }catch{return false}
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseTabs(result: Record<string, unknown>, invalid: Error): BrowserTabsObservation {
  const { tabId, documentId } = result;
  if (typeof tabId !== "string" || !browserId.test(tabId) || typeof documentId !== "string" || !browserId.test(documentId) ||
      !Array.isArray(result.tabs) || result.tabs.length < 1 || result.tabs.length > MAX_BROWSER_TABS) throw invalid;
  const ids = new Set<string>();
  const tabs = result.tabs.map((item: unknown) => {
    if (!isRecord(item) || typeof item.id !== "string" || !browserId.test(item.id) ||
        typeof item.title !== "string" || item.title.length > MAX_BROWSER_TAB_TITLE_LENGTH || typeof item.url !== "string") {
      throw invalid;
    }
    const { id, title, url } = item;
    if (ids.has(id.toLowerCase())) throw invalid;
    ids.add(id.toLowerCase());
    if (url !== "" && url !== "about:blank") {
      const address = browserNavigationUrl(url)??projectPage(url);
      if (!address || address.search || address.hash) throw invalid;
    }
    return { id, title, url };
  });
  if (!tabs.some(tab => tab.id === tabId)) throw invalid;
  const status: Pick<BrowserTabsObservation,"loading"|"canGoBack"|"canGoForward"> = {};
  for (const key of ["loading","canGoBack","canGoForward"] as const) {
    const value = result[key];
    if (value === undefined) continue;
    if (typeof value !== "boolean") throw invalid;
    status[key] = value;
  }
  return { kind: "tabs", tabId, documentId, tabs, ...status };
}

function exactBrowserId(value: unknown): value is string {
  return typeof value === "string" && value.length === 36 && browserId.test(value);
}

export function parseObservation(reply: unknown, kind: BrowserObserveKind): BrowserObservation {
  const invalid = new Error("Получен некорректный ответ от браузера.");
  if (!isRecord(reply)) throw invalid;
  if (reply.ok === false && typeof reply.error === "string") {
    const code=kind==="screenshot"?captureIssue(reply.error):undefined;
    if(code)throw captureError(code);
    throw new Error("Текущая вкладка браузера недоступна для этого чата.");
  }
  const result = reply.result;
  if (reply.ok !== true || !isRecord(result) || result.kind !== kind) throw invalid;
  const {userRevision} = result;
  if (userRevision !== undefined && (typeof userRevision !== "number" || !Number.isSafeInteger(userRevision) || userRevision < 0)) throw invalid;
  const activity = userRevision === undefined ? {} : {userRevision};
  if (kind === "tabs") return { ...parseTabs(result, invalid), ...activity };
  if(kind==='diagnostic'){
    const {tabId,documentId,op,data}=result
    if(!exactBrowserId(tabId)||!exactBrowserId(documentId)||!isRecord(data)||Array.isArray(data)||
      !diagnosticOps.some(name=>name===op)||Buffer.byteLength(JSON.stringify(data))>32768)throw invalid
    if(data.outcome!=='applied'&&data.outcome!=='rejected'&&data.outcome!=='unknown')throw invalid
    if(data.outcome==='applied'&&typeof op==='string'){
      if((op.startsWith('trace.')||op.startsWith('cpu.')||op.startsWith('heap.'))&&!exactBrowserId(data.id))throw invalid
      if((op==='console'||op==='network.list')&&!Array.isArray(data.entries))throw invalid
      if(op==='network.get'&&(!isRecord(data.entry)||!exactBrowserId(data.entry.id)))throw invalid
      if(op==='frames'&&!Array.isArray(data.frames))throw invalid
      if(op==='audit'&&!isRecord(data.accessibility))throw invalid
      if(op==='performance'&&typeof data.elements!=='number')throw invalid
    }
    return {kind,tabId,documentId,op:op as DiagnosticRequest['op'],data,...activity}
  }
  if(kind==='files'){
    const {tabId,documentId,files}=result
    if(!exactBrowserId(tabId)||!exactBrowserId(documentId)||!Array.isArray(files)||files.length>64)throw invalid
    return {kind,tabId,documentId,files:files.map(row=>{
      if(!isRecord(row)||!exactBrowserId(row.id)||typeof row.name!=='string'||row.name.length>255||
        typeof row.mime!=='string'||row.mime.length>128||typeof row.bytes!=='number'||!Number.isSafeInteger(row.bytes)||row.bytes<0)throw invalid
      const {id,name,mime,bytes,status,sha256}=row
      if(status==='completed'){
        if(typeof sha256!=='string'||!/^[a-f0-9]{64}$/.test(sha256))throw invalid
        return {id,name,mime,bytes,status,sha256,...(row.source==='capture'?{source:'capture' as const}:{})}
      }
      if(status!=='cancelled'&&status!=='running'&&status!=='too_large'&&status!=='unavailable'&&status!=='interrupted')throw invalid
      return {id,name,mime,bytes,status}
    })}
  }
  if (typeof result.url !== "string" || typeof result.title !== "string" || typeof result.documentId !== "string") {
    throw invalid;
  }
  const document = { url: result.url, title: result.title, documentId: result.documentId, ...activity };
  if (kind === "snapshot" && Array.isArray(result.items)) {
    if (result.truncated !== undefined && typeof result.truncated !== "boolean") throw invalid;
    const coverage = result.truncated === undefined ? {} : { truncated: result.truncated };
    if(result.empty===true){
      if(!exactBrowserId(result.tabId)||!exactBrowserId(document.documentId)||document.url!==""||document.title!==""||
         result.items.length||result.snapshotId!==undefined)throw invalid;
      return {kind,...document,...coverage,tabId:result.tabId,empty:true,items:[]};
    }
    const scope = typeof result.tabId === "string" && browserId.test(result.tabId) &&
      typeof result.snapshotId === "string" && browserId.test(result.snapshotId) && browserId.test(result.documentId)
      ? { tabId: result.tabId, snapshotId: result.snapshotId } : undefined;
    const items = result.items.map((item: unknown) => {
      if (!isRecord(item) || typeof item.role !== "string" || typeof item.name !== "string") throw invalid;
      const { role, name, ref } = item;
      return scope && typeof ref === "string" && browserRef.test(ref) ? { role, name, ref,...formState(item) } : { role, name };
    });
    return { kind, ...document, ...scope, ...coverage, items };
  }
  if (kind === "screenshot") {
    const {tabId,screenshotId,captureId,width,height,maskedRegions}=result;
    if(maskedRegions!==undefined&&(typeof maskedRegions!=="number"||!Number.isSafeInteger(maskedRegions)||maskedRegions<1||maskedRegions>64))throw invalid;
    if(!exactBrowserId(tabId)||!exactBrowserId(screenshotId)||!exactBrowserId(captureId)||captureId!==screenshotId||
      !exactBrowserId(document.documentId)||Object.hasOwn(result,"imageBase64")||
      typeof width!=="number"||!Number.isSafeInteger(width)||width<1||width>MAX_CAPTURE_WIDTH||
      typeof height!=="number"||!Number.isSafeInteger(height)||height<1||height>MAX_CAPTURE_HEIGHT)throw invalid;
    const address=browserNavigationUrl(document.url)??projectPage(document.url);
    if(!address||address.search||address.hash)throw invalid;
    return {kind,...document,tabId,screenshotId,captureId,width,height,...(maskedRegions?{maskedRegions}:{})};
  }
  throw invalid;
}

// OpenCode's explicit TabTarget shape is adapted to Pi Pa's document-generation ID.
export function observeBrowser(connection:BrowserConnection,kind:"tabs",signal?:AbortSignal):Promise<BrowserTabsObservation>;
export function observeBrowser(connection:BrowserConnection,kind:"files",target:BrowserTabTarget,signal?:AbortSignal):
  Promise<Extract<BrowserObservation,{kind:"files"}>>;
export function observeBrowser(connection:BrowserConnection,kind:"snapshot",
  target:BrowserTabTarget,signal?:AbortSignal,filter?:{find:string}):Promise<Extract<BrowserObservation,{kind:"snapshot"}>>;
export function observeBrowser(connection:BrowserConnection,kind:"screenshot",
  target:BrowserTabTarget,signal?:AbortSignal,captureCallKey?:string):Promise<Extract<BrowserObservation,{kind:"screenshot"}>>;
export async function observeBrowser(connection:BrowserConnection,kind:BrowserObserveKind,
  targetOrSignal?:BrowserTabTarget|AbortSignal,signal?:AbortSignal,options?:string|{find:string}):Promise<BrowserObservation>{
  if(kind==="tabs")return parseObservation(await exchangeBrowser(connection,{type:kind},OBSERVE_DEADLINE_MS,targetOrSignal as AbortSignal|undefined),kind);
  const captureCallKey = typeof options === "string" ? options : undefined;
  const find = typeof options === "object" ? options.find : undefined;
  if(kind==="snapshot" && options!==undefined && !isBrowserFindText(find))throw new Error("Укажите текст для поиска на странице.");
  if(!targetOrSignal||!("tabId"in targetOrSignal)||!exactBrowserId(targetOrSignal.tabId)||!exactBrowserId(targetOrSignal.documentId)||
    kind==="screenshot"&&!isCaptureCallKey(captureCallKey))throw new Error("Сначала запросите точные tabId и documentId через browser_tabs.");
  const target={tabId:targetOrSignal.tabId,documentId:targetOrSignal.documentId};
  const observed=parseObservation(await exchangeBrowser(connection,{type:kind,target,...(captureCallKey?{captureCallKey}:{}),
    ...(find?{find}:{})},OBSERVE_DEADLINE_MS,signal),kind);
  if(observed.kind==="tabs"||observed.tabId!==target.tabId||observed.documentId!==target.documentId)
    throw new Error("Вкладка или её документ изменились.");
  if(find && (observed.kind!=="snapshot" || observed.truncated===undefined))
    throw new Error("Браузер не подтвердил результат поиска.");
  return observed;
}

function validFrame(frame:unknown):frame is HeadlessFrame{
  const dimension=(n:unknown)=>typeof n==='number'&&Number.isSafeInteger(n)&&n>0
  const box=(v:unknown)=>isRecord(v)&&Number.isSafeInteger(v.x)&&Number.isSafeInteger(v.y)&&dimension(v.width)&&dimension(v.height)
  return isRecord(frame)&&exactBrowserId(frame.pageId)&&box(frame.clip)&&
    [frame.viewportWidth,frame.viewportHeight,frame.pageWidth,frame.pageHeight].every(dimension)&&
    (frame.nextX===undefined||dimension(frame.nextX))&&(frame.nextY===undefined||dimension(frame.nextY))&&
    Array.isArray(frame.elements)&&frame.elements.length<=60&&frame.elements.every((item:unknown)=>
      isRecord(item)&&box(item)&&typeof item.role==='string'&&typeof item.name==='string'&&item.name.length<=160)&&
    (frame.delivery==='model'||frame.delivery==='text-only')
}

export async function inspectScreenshot(connection:BrowserConnection,target:BrowserTabTarget,screenshot:ScreenshotOptions,
  captureCallKey:string,signal?:AbortSignal){
  if(!isScreenshotOptions(screenshot))throw new Error('Choose viewport, full, region with clip, or element with a selector or snapshotId and ref.')
  const reply=await exchangeBrowser(connection,{type:'screenshot',target,screenshot,captureCallKey},36_000,signal)
  if(!isRecord(reply)||reply.ok!==true||!isRecord(reply.result)){
    const code=isRecord(reply)?captureIssue(reply.error):undefined
    throw code?captureError(code):new Error('Не удалось получить снимок страницы.')
  }
  const {imageBase64,frame,...raw}=reply.result
  const receipt=parseObservation({ok:true,result:raw},'screenshot')
  const measured=isRecord(frame)?{...frame,pageId:receipt.tabId}:undefined
  if(receipt.kind!=='screenshot'||receipt.tabId!==target.tabId||receipt.documentId!==target.documentId||
    !isRecord(frame)||frame.mode!==screenshot.mode||typeof frame.background!=='boolean'||
    !validFrame(measured)||measured.delivery!==(screenshot.vision?'model':'text-only')||
    (screenshot.vision?(typeof imageBase64!=='string'||imageBase64.length>4*Math.ceil(MAX_BROWSER_CAPTURE_BYTES/3)||
      !imageBase64.startsWith('iVBORw0KGgo')):imageBase64!==undefined))throw Error('Не удалось подтвердить снимок страницы.')
  const {viewportWidth,viewportHeight,pageWidth,pageHeight,clip,elements,delivery}=measured
  const bounds=({x,y,width,height}:HeadlessFrame['clip'])=>({x,y,width,height})
  const metadata={mode:screenshot.mode,background:frame.background,viewportWidth,viewportHeight,pageWidth,pageHeight,
    clip:bounds(clip),elements:elements.map(item=>({
      role:item.role,name:item.name,...bounds(item)})),delivery}
  return {receipt,frame:metadata,image:typeof imageBase64==='string'?imageBase64:undefined}
}

export async function inspectHeadless(connection:BrowserConnection,headless:HeadlessRequest,captureCallKey:string,signal?:AbortSignal){
  if(!isHeadlessRequest(headless))throw new Error('Use either a full HTTP(S) URL and optional viewport, or a pageId from this turn.')
  const reply=await exchangeBrowser(connection,{type:'screenshot',headless,captureCallKey},36_000,signal)
  const invalid=new Error('Не удалось подтвердить фрагмент фоновой страницы.')
  if(!isRecord(reply)||reply.ok!==true||!isRecord(reply.result)){
    const code=isRecord(reply)?captureIssue(reply.error):undefined
    throw code?captureError(code):invalid
  }
  const {imageBase64,headless:frame,...result}=reply.result
  const receipt=parseObservation({ok:true,result},'screenshot')
  if(receipt.kind!=='screenshot'||!validFrame(frame)||frame.pageId!==receipt.tabId||
    headless.pageId&&frame.pageId!==headless.pageId)throw invalid
  if(frame.delivery==='model'){
    if(!headless.vision||typeof imageBase64!=='string'||imageBase64.length>4*Math.ceil(MAX_BROWSER_CAPTURE_BYTES/3)||
      !imageBase64.startsWith('iVBORw0KGgo'))throw invalid
  }else if(imageBase64!==undefined)throw invalid
  return {receipt,frame,image:typeof imageBase64==='string'?imageBase64:undefined}
}

const inputMessages: Record<BrowserInputOutcome, string> = {
  applied: "Браузер применил действие к вкладке.",
  rejected: "Действие не было разрешено или его параметры недействительны.",
  stale_ref: "Ссылка на элемент устарела. Для нового действия получите browser_snapshot.",
  unknown: "Исход действия неизвестен. Не повторяйте действие автоматически. Проверьте вкладку, пользователь тоже мог её изменить.",
};

type ToolInputResult = Omit<BrowserInputResult, "actionId"> & { actionId?: string };

export async function executeBrowserInput(
  connection: BrowserConnection, target: BrowserInputTarget, operation: BrowserInputOperation, signal?: AbortSignal,
): Promise<ToolInputResult> {
  return mutateBrowser(connection, { type: "input", target, operation }, "browser_snapshot", signal);
}

export function saveBrowserFile(connection:BrowserConnection,target:BrowserTabTarget,fileId:string,path:string,signal?:AbortSignal){
  return mutateBrowser(connection,{type:'input',target,operation:{kind:'files-get',fileId,path}},'browser_tabs',signal)
}

export async function executeBrowserNavigation(
  connection: BrowserConnection, target: BrowserTabTarget, operation: BrowserNavigationOperation, signal?: AbortSignal,
): Promise<ToolInputResult> {
  return mutateBrowser(connection, { type: "input", target, operation }, "browser_tabs", signal);
}

export async function executeBrowserScroll(
  connection: BrowserConnection, target: BrowserTabTarget, operation: BrowserScrollOperation, signal?: AbortSignal,
): Promise<ToolInputResult> {
  return mutateBrowser(connection, { type: "input", target, operation }, "browser_tabs", signal);
}

export async function executeBrowserPointer(
  connection: BrowserConnection, target: BrowserPointerTarget, operation: BrowserPointerOperation, signal?: AbortSignal,
): Promise<ToolInputResult> {
  return mutateBrowser(connection, { type: "input", target, operation }, "browser_screenshot", signal);
}

const staleMessages = {
  browser_snapshot: inputMessages.stale_ref,
  browser_tabs: "Вкладка изменилась. Обновите browser_tabs для общей вкладки или browser_headless с тем же pageId для фоновой.",
  browser_screenshot: "Снимок вкладки устарел. Для нового действия получите browser_screenshot.",
};

async function mutateBrowser(
  connection: BrowserConnection, request: BrowserToolInput, scopeTool: keyof typeof staleMessages, signal?: AbortSignal,
): Promise<ToolInputResult> {
  const inputResult = (outcome: BrowserInputOutcome, actionId?: string): ToolInputResult => ({
    kind: "input", outcome, ...(actionId ? { actionId } : {}),
    message: outcome === "stale_ref" ? staleMessages[scopeTool] + " Пользователь мог изменить страницу." : inputMessages[outcome],
  });
  if (!isBrowserToolInput(request)) return inputResult("rejected");
  try {
    const reply = await exchangeBrowser(connection, request, isBrowserNavigationInput(request) ? NAVIGATION_DEADLINE_MS : INPUT_DEADLINE_MS, signal);
    if (!isRecord(reply)) return inputResult("unknown");
    if (reply.ok === false && typeof reply.error === "string") return inputResult("rejected");
    const result = reply.result;
    if (reply.ok !== true || !isRecord(result) || result.kind !== "input" || typeof result.message !== "string" ||
      typeof result.actionId !== "string" || !browserId.test(result.actionId)) return inputResult("unknown");
    const { outcome } = result;
    if (outcome !== "applied" && outcome !== "rejected" && outcome !== "stale_ref" && outcome !== "unknown") {
      return inputResult("unknown", result.actionId);
    }
    const nextTarget=confirmedBrowserTarget(request,outcome,result.nextTarget);
    const issue=scopeTool==="browser_screenshot"&&outcome==="rejected"?captureIssue(result.message):undefined;
    return {...inputResult(outcome,result.actionId),...(nextTarget?{nextTarget}:{}),...(issue?{message:captureText(issue)}:{})};
  } catch (error) {
    return inputResult(error instanceof BrowserPipeError && !error.dispatched ? "rejected" : "unknown");
  }
}

export async function inspectBrowser(connection:BrowserConnection,target:BrowserTabTarget,diagnostic:unknown,signal?:AbortSignal){
  if(!isDiagnosticRequest(diagnostic)||!exactBrowserId(target.tabId)||!exactBrowserId(target.documentId))
    throw Error('Проверьте параметры диагностики вкладки.')
  try{
    const reply=await exchangeBrowser(connection,{type:'diagnostic',target,diagnostic},36_000,signal)
    if(isRecord(reply)&&reply.ok===false){
      if(diagnostic.op.endsWith('.start')||diagnostic.op.endsWith('.stop')||diagnostic.op==='heap.snapshot')throw Error()
      return {outcome:'rejected',reason:'Check the current browser target and diagnostic id.'}
    }
    const result=parseObservation(reply,'diagnostic')
    if(result.kind!=='diagnostic'||result.op!==diagnostic.op||result.tabId!==target.tabId||result.documentId!==target.documentId)throw Error()
    const data=result.data
    if(data.outcome==='applied'&&diagnostic.id){
      const observedId=diagnostic.op==='network.get'&&isRecord(data.entry)?data.entry.id:data.id
      if(observedId!==diagnostic.id||data.otherId!==diagnostic.otherId)throw Error()
      if(diagnostic.op==='heap.object'&&(!isRecord(data.object)||data.object.objectId!==diagnostic.objectId))throw Error()
    }
    return {...data,outcome:data.outcome,...(result.userRevision===undefined?{}:{userRevision:result.userRevision})}
  }catch(error){
    if(error instanceof BrowserPipeError&&!error.dispatched)return {outcome:'rejected',reason:'Diagnostic request was not sent.'}
    return {outcome:'unknown',reason:'No confirmed result. Do not retry automatically.'}
  }
}

async function exchangeBrowser(
  connection: BrowserConnection,
  request: {type:BrowserObserveKind;target?:BrowserTabTarget;captureCallKey?:string;find?:string;headless?:HeadlessRequest;screenshot?:ScreenshotOptions;diagnostic?:DiagnosticRequest}|BrowserToolInput,
  timeout: number,
  signal?: AbortSignal,
): Promise<unknown> {
  if (signal?.aborted) throw new BrowserPipeError("Операция браузера отменена.", false);
  const outgoing = JSON.stringify({ token: connection.token, ...request }) + "\n";
  if (Buffer.byteLength(outgoing) > MAX_BROWSER_REQUEST_BYTES) {
    throw new BrowserPipeError("Запрос браузера превышает допустимый размер.", false);
  }
  const reply = Promise.withResolvers<string>();
  const socket = createConnection({ path: connection.endpoint });
  let dispatched = false;
  const fail = (message: string) => reply.reject(new BrowserPipeError(message, dispatched));
  const onAbort = () => fail("Операция браузера отменена.");
  const deadline = setTimeout(() => fail("Время ожидания ответа браузера истекло."), timeout);
  let bytes = 0;
  let buffer = "";

  try {
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.once("error", () => fail("Не удалось связаться с браузером."));
    socket.once("close", () => fail("Браузер закрыл соединение до ответа."));
    socket.once("connect", () => {
      dispatched = true;
      socket.write(outgoing);
    });
    socket.setEncoding("utf8").on("data", (part: string) => {
      bytes += Buffer.byteLength(part);
      if (bytes > MAX_REPLY_BYTES) {
        fail("Ответ браузера превышает допустимый размер.");
        return;
      }
      buffer += part;
      const end = buffer.indexOf("\n");
      if (end !== -1) reply.resolve(buffer.slice(0, end));
    });
    const line = await reply.promise;
    try {
      return JSON.parse(line) as unknown;
    } catch {
      throw new BrowserPipeError("Получен некорректный ответ от браузера.", dispatched);
    }
  } finally {
    clearTimeout(deadline);
    signal?.removeEventListener("abort", onAbort);
    socket.destroy();
  }
}
