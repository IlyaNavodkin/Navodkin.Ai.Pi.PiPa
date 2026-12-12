import {isCaptureIssue} from '../contracts/capture-status';
import { isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isCoreRequest, type CoreResponse } from '../contracts';
import {isCaptureCallKey} from '../contracts/browser-capture';
import { confirmedBrowserTarget, isBrowserInputScope, isBrowserNavigationInput, isBrowserScrollInput } from '../contracts/browser';
import type { BrowserInputOutcome, BrowserInputRequest, BrowserInputResult, BrowserObservation, BrowserObserveRequest, BrowserObserveResult, BrowserToolInput } from '../contracts/browser';
import { createPiRuntime } from '../pi-adapter/src/runtime';
import { createBrowserBridge } from './browser-bridge';
import { Core } from './core';
import { RequestError } from './store';

const profile = process.argv[2];
if (!process.send || !profile || !isAbsolute(profile)) {
  throw new Error('Core requires a private IPC connection and an absolute profile directory');
}

function send(response: CoreResponse): void {
  if (process.connected) process.send?.(response, undefined, undefined, () => undefined);
}

const observations = new Map<string, (response?: BrowserObserveResult['reply']) => void>();

function observeBrowser(request:BrowserObserveRequest,signal:AbortSignal):Promise<BrowserObservation> {
  if (!process.connected||signal.aborted) return Promise.reject(new Error('Окно общего браузера недоступно.'));
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const cancel=()=>{send({browserObserveCancel:id});observations.get(id)?.()};
    const timer=setTimeout(cancel,request.headless||request.screenshot||request.diagnostic?30_000:5000);
    observations.set(id,response=>{
      clearTimeout(timer);
      signal.removeEventListener('abort',cancel);
      observations.delete(id);
      if(response?.ok){
        const result=response.result;
        try {
          signal.throwIfAborted();
          if(result.kind==='screenshot'){
            const matches=request.headless?result.headless?.pageId===result.tabId&&
              (!request.headless.pageId||request.headless.pageId===result.tabId):
              !result.headless&&request.target?.tabId===result.tabId&&request.target.documentId===result.documentId
            if(request.type!=='screenshot'||!request.turnId||!isCaptureCallKey(request.captureCallKey)||!matches||typeof result.imageBase64!=='string')
              throw Error('Снимок не соответствует активной вкладке.');
            const {imageBase64,...receipt}=result;
            // Keep the site and crop geometry with the chat card, never DOM text or URL parameters.
            const frame=result.headless??result.frame
            const view=frame?{site:new URL(result.url).host,viewportWidth:frame.viewportWidth,viewportHeight:frame.viewportHeight,
              ...(result.frame?{mode:result.frame.mode,background:result.frame.background}:{}),
              pageWidth:frame.pageWidth,pageHeight:frame.pageHeight,clip:frame.clip}:undefined
            const saved=core.recordBrowserCapture({id:result.screenshotId,projectId:request.projectId,conversationId:request.conversationId,
              turnId:request.turnId,callKey:request.captureCallKey,tabId:result.tabId,documentId:result.documentId,
              width:result.width,height:result.height,base64:imageBase64,view});
            const deliver=(request.headless?.vision||request.screenshot?.vision)&&frame?.delivery==='model'
            resolve({...receipt,captureId:saved.id,...(deliver?{imageBase64}:{})});
          }else if(result.kind==='files'&&request.target?.tabId===result.tabId&&request.target.documentId===result.documentId){
            const captures=core.browserCaptureFiles(request,result.tabId)
            resolve({...result,files:[...result.files,...captures]})
          }else resolve(result);
        }catch(error){reject(error);}
      }
      else reject(new Error(response?.error ?? 'Вкладка не ответила на запрос просмотра.'));
    });
    signal.addEventListener('abort',cancel,{once:true});
    if(signal.aborted)cancel();else send({browserObserve:{id,request}});
  });
}

const pendingInput = new Map<string, {
  request: BrowserInputRequest; turnId: string; signal: AbortSignal; complete: (result?: BrowserInputResult) => void;
}>();

function requestBrowserInput(
  input: BrowserToolInput, scope: { projectId: string; conversationId: string; turnId: string }, peer: AbortSignal,
): Promise<BrowserInputResult> {
  if (!process.connected || peer.aborted) return Promise.reject(new Error('Окно общего браузера недоступно.'));
  const { projectId, conversationId, turnId } = scope;
  const request = { ...input, projectId, conversationId,turnId, actionId: randomUUID() };
  const { actionId } = request;
  let turnSignal: AbortSignal;
  try {
    turnSignal = core.beginBrowserInput(turnId, request);
  } catch (error) {
    if (!(error instanceof RequestError)) throw error;
    return Promise.resolve({ kind: 'input', actionId, outcome: 'rejected', message: error.message });
  }
  const signal = AbortSignal.any([peer, turnSignal]);
  const navigation = isBrowserNavigationInput(request);
  const explanations: Record<BrowserInputOutcome, string> = {
    applied: 'Браузер применил действие к вкладке.',
    rejected: 'Действие недоступно в текущей вкладке.',
    stale_ref: navigation || isBrowserScrollInput(request)
      ? 'Вкладка изменилась. Получите новый список вкладок.' : 'Страница или элемент изменились. Получите новый снимок.',
    unknown: 'Исход действия неизвестен. Не повторяйте действие автоматически.',
  };
  return new Promise((resolve, reject) => {
    function cancel() { complete(); }
    function complete(result?: BrowserInputResult) {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      pendingInput.delete(actionId);
      if (!result) send({ browserInputCancel: actionId });
      try {
        const outcome = core.finishBrowserInput(actionId, result?.outcome);
        const nextTarget=confirmedBrowserTarget(request,outcome,result?.nextTarget);
        resolve({kind:'input',actionId,outcome,message:explanations[outcome],...(nextTarget?{nextTarget}:{})});
      } catch (error) { reject(error); }
    }
    const timer = setTimeout(cancel, navigation ? 40_000 : 28_000);
    pendingInput.set(actionId, { request, turnId, signal, complete });
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    else send({ browserInput: request });
  });
}

const browser = createBrowserBridge(observeBrowser, requestBrowserInput);
const pi = createPiRuntime();
const core = new Core(profile, pi.open, event => send({ event }), pi.models, browser, undefined, pi.clone, undefined, pi.rewind,notice=>send({notice}));

process.on('message', async (message: unknown) => {
  if(message&&typeof message==='object'&&'type' in message&&message.type==='main.fault'){
    if('code' in message&&(isCaptureIssue(message.code)||message.code==='BRW-303'||message.code==='BRW-304'||message.code==='BRW-305'||message.code==='APP-002'||message.code==='APP-003'))
      core.recordFault(message.code,'projectId' in message&&typeof message.projectId==='string'?message.projectId:undefined);
    return;
  }
  if (message && typeof message === 'object' && 'type' in message && message.type === 'workflow-browser-scope') {
    if ('scope' in message && (message.scope === null || isBrowserInputScope(message.scope))) {
      core.setWorkflowBrowserScope(message.scope ?? undefined);
    }
    return;
  }
  if (message && typeof message === 'object' && 'browserInputResult' in message) {
    const result = message.browserInputResult as BrowserInputResult;
    pendingInput.get(result.actionId)?.complete(result);
    return;
  }
  if (message && typeof message === 'object' && 'authorizeBrowserInput' in message && typeof message.authorizeBrowserInput === 'string') {
    const actionId = message.authorizeBrowserInput;
    const pending = pendingInput.get(actionId);
    let allowed = false;
    if (pending && !pending.signal.aborted) {
      try { allowed = core.authorizeBrowserInput(pending.request, pending.turnId); } catch { allowed = false; }
    }
    send({ browserInputAuthority: { actionId, allowed } });
    return;
  }
  if (message && typeof message === 'object' && 'browserObserveResult' in message) {
    const { id, reply } = message.browserObserveResult as BrowserObserveResult;
    observations.get(id)?.(reply);
    return;
  }
  if (!message || typeof message !== 'object' || !('id' in message) || typeof message.id !== 'string') return;
  const { id } = message;
  if (!('request' in message) || !isCoreRequest(message.request)) {
    send({ id, error: 'Некорректная команда.' });
    return;
  }
  try {
    send({ id, value: await core.handle(message.request) });
  } catch (error) {
    send({ id, error: error instanceof RequestError ? error.message : 'Не удалось выполнить команду Core.' });
  }
});

process.once('disconnect', () => {
  for (const complete of observations.values()) complete();
  for (const pending of pendingInput.values()) pending.complete();
  void core.close().then(() => process.exit(0), () => process.exit(1));
});
