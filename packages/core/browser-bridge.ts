import {captureIssue,captureText} from '../contracts/capture-status';
import {chmodSync,lstatSync,mkdtempSync,rmdirSync} from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Socket } from 'node:net';
import {isCaptureCallKey} from '../contracts/browser-capture';
import {isHeadlessRequest,isScreenshotOptions,type ScreenshotOptions,type HeadlessRequest} from '../contracts/browser';
import { isBrowserFindText, isBrowserTabTarget,isBrowserNavigationInput, isBrowserToolInput, MAX_BROWSER_REQUEST_BYTES, type BrowserInputResult, type BrowserObservation, type BrowserObserveRequest, type BrowserToolInput } from '../contracts/browser';

export interface BrowserLease {
  env: { PIPA_BROWSER_ENDPOINT: string; PIPA_BROWSER_TOKEN: string };
  release(): void;
}

interface BrowserScope {
  projectId: string;
  conversationId: string;
  signal?: AbortSignal;
  active?: () => boolean | string;
  allowInput?: boolean;
  allowFileRead?:boolean;
  allowFileWrite?:boolean;
  allowNavigation?: boolean;
}

export interface BrowserBridge {
  authorize(scope: BrowserScope): Promise<BrowserLease>;
  close(): Promise<void>;
}

import {isDiagnosticRequest,type DiagnosticRequest} from '../contracts/browser-diagnostics'
type Observe = (request: BrowserObserveRequest,signal:AbortSignal) => Promise<BrowserObservation>;
type Input = (request: BrowserToolInput, scope: { projectId: string; conversationId: string; turnId: string }, signal: AbortSignal) => Promise<BrowserInputResult>;
type ToolReply = { ok: true; result: BrowserObservation | BrowserInputResult } | { ok: false; error: string };
type Respond = (reply: ToolReply) => void;
type WireRequest={type:'tabs';token:string}|
  {type:'diagnostic';token:string;target:import('../contracts/browser').BrowserTabTarget;diagnostic:DiagnosticRequest}|
  {type:'screenshot';token:string;captureCallKey:string;headless:HeadlessRequest}|
  ({type:'snapshot'|'screenshot'|'files';token:string;target:import('../contracts/browser').BrowserTabTarget;captureCallKey?:string;find?:string;screenshot?:ScreenshotOptions})|
  (BrowserToolInput&{token:string});
type Lease = BrowserScope & { sockets: Set<Socket>; observing: boolean; release(): void };

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_OBSERVATIONS = 8;
const REQUEST_TIMEOUT_MS = 6000;
const DENIED = 'Доступ к наблюдению браузера недоступен.';
const BAD_REQUEST = 'Некорректный запрос наблюдения браузера.';
const OBSERVE_FAILED = 'Не удалось получить наблюдение браузера.';

export function parseBrowserLeaseRequest(line:Buffer):WireRequest|undefined {
  try {
    const value: unknown = JSON.parse(line.toString('utf8'));
    if (!value || typeof value !== 'object' || !('type' in value) || !('token' in value) ||
        typeof value.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value.token)) return;
    const token = value.token;
    if(value.type==='diagnostic'&&Object.keys(value).length===4&&'target'in value&&isBrowserTabTarget(value.target)&&
      Object.keys(value.target).length===2&&'diagnostic'in value&&isDiagnosticRequest(value.diagnostic))
      return {type:'diagnostic',token,target:value.target,diagnostic:value.diagnostic}
    if(value.type==='tabs'&&Object.keys(value).length===2)return {type:'tabs',token};
    if(value.type==='screenshot'&&Object.keys(value).length===4&&'headless'in value&&isHeadlessRequest(value.headless)&&
      'captureCallKey'in value&&isCaptureCallKey(value.captureCallKey)){
      return {type:'screenshot',token,headless:value.headless,captureCallKey:value.captureCallKey}
    }
    if((value.type==='snapshot'||value.type==='screenshot'||value.type==='files')&&'target'in value&&isBrowserTabTarget(value.target)&&Object.keys(value.target).length===2){
      const {tabId,documentId}=value.target;
      if(value.type==='screenshot'&&Object.keys(value).length===5&&'captureCallKey'in value&&isCaptureCallKey(value.captureCallKey)&&
        'screenshot'in value&&isScreenshotOptions(value.screenshot)){
        return {type:'screenshot',token,target:{tabId,documentId},captureCallKey:value.captureCallKey,screenshot:value.screenshot}
      }
      if(value.type==='files'&&Object.keys(value).length===3)return {type:'files',token,target:{tabId,documentId}};
      if(value.type==='snapshot'&&Object.keys(value).length===3)return {type:'snapshot',token,target:{tabId,documentId}};
      if(value.type==='snapshot'&&Object.keys(value).length===4&&'find'in value&&isBrowserFindText(value.find))
        return {type:'snapshot',token,target:{tabId,documentId},find:value.find};
      if(value.type==='screenshot'&&Object.keys(value).length===4&&'captureCallKey'in value&&isCaptureCallKey(value.captureCallKey))
        return {type:'screenshot',token,target:{tabId,documentId},captureCallKey:value.captureCallKey};
    }
    if (Object.keys(value).length === 4 && isBrowserToolInput(value)) {
      return { ...value, token };
    }
  } catch {
    return;
  }
}

function activity(lease: Lease): boolean | string {
  try {
    return lease.active ? lease.active() : true;
  } catch {
    return false;
  }
}

export function createBrowserBridge(observe: Observe, input?: Input): BrowserBridge {
  // Same protocol and token, native local stream only. /tmp keeps sun_path short even
  // on macOS, where TMPDIR can exceed the platform socket path limit.
  let privateDir:string|undefined
  let endpoint = `\\\\.\\pipe\\pipa-browser-${randomUUID()}`;
  const leases = new Map<string, Lease>();
  const sockets = new Set<Socket>();
  const server = createServer({ allowHalfOpen: true }, accept);
  server.maxConnections = 32;
  server.on('error', () => { void close(); });
  let starting: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  let closed = false;
  let observations = 0;

  function listen(): Promise<void> {
    return starting ??= new Promise((resolve, reject) => {
      const onListening = () => {
        server.off('error', onError);
        if(privateDir){
          try{
            const info=lstatSync(endpoint)
            if(!info.isSocket()||info.uid!==process.getuid?.())throw Error()
            chmodSync(endpoint,0o600)
          }catch{onError();void close();return}
        }
        resolve();
      };
      const onError = () => {
        server.off('listening', onListening);
        server.off('error', onError);
        reject(new Error('Не удалось открыть канал наблюдения браузера.'));
      };
      server.once('listening', onListening);
      server.once('error', onError);
      try {
        if(process.platform!=='win32'){
          if(process.platform!=='linux'&&process.platform!=='darwin')throw Error()
          privateDir=mkdtempSync('/tmp/ppb-'+randomUUID()+'-')
          const info=lstatSync(privateDir)
          if(!info.isDirectory()||info.uid!==process.getuid?.()||(info.mode&0o077)!==0)throw Error()
          endpoint=privateDir+'/view.sock'
        }
        server.listen({ path: endpoint, readableAll: false, writableAll: false });
      } catch {
        onError();
      }
    });
  }

  async function authorize(scope: BrowserScope): Promise<BrowserLease> {
    scope.signal?.throwIfAborted();
    if (closed) throw new Error(DENIED);
    try{await listen()}catch(error){await close();throw error}
    scope.signal?.throwIfAborted();
    if (closed) throw new Error(DENIED);
    const token = randomBytes(32).toString('base64url');
    const lease: Lease = {
      ...scope,
      sockets: new Set(),
      observing: false,
      release() {
        if (leases.get(token) !== lease) return;
        leases.delete(token);
        scope.signal?.removeEventListener('abort', lease.release);
        for (const socket of lease.sockets) socket.destroy();
      },
    };
    leases.set(token, lease);
    scope.signal?.addEventListener('abort', lease.release, { once: true });
    return { env: { PIPA_BROWSER_ENDPOINT: endpoint, PIPA_BROWSER_TOKEN: token }, release: lease.release };
  }

  async function handle(request: WireRequest | undefined, socket: Socket, respond: Respond, signal: AbortSignal): Promise<void> {
    if (!request) return respond({ ok: false, error: BAD_REQUEST });
    const lease = leases.get(request.token);
    if (closed || !lease) return respond({ ok: false, error: DENIED });
    const turn = activity(lease);
    if (!turn) return respond({ ok: false, error: DENIED });
    if (request.type!=='input'&&(!lease.allowNavigation||typeof turn!=='string')) {
      return respond({ ok: false, error: 'Доступ к списку вкладок недоступен для этого агента.' });
    }
    if (request.type === 'input' && (!input || typeof turn !== 'string' ||
        (isBrowserNavigationInput(request) ? !lease.allowNavigation : !lease.allowInput))) {
      return respond({ ok: false, error: 'Управляемый ввод недоступен для этого агента.' });
    }
    if(request.type==='input'){
      const {kind}=request.operation
      if(((kind==='upload'||kind==='drop')&&!lease.allowFileRead)||(kind==='files-get'&&!lease.allowFileWrite)){
        return respond({ok:false,error:DENIED})
      }
    }
    if (lease.observing || observations >= MAX_OBSERVATIONS) {
      return respond({ ok: false, error: 'Канал наблюдения браузера занят.' });
    }

    lease.sockets.add(socket);
    socket.once('close', () => lease.sockets.delete(socket));
    lease.observing = true;
    observations++;
    try {
      const scope = { projectId: lease.projectId, conversationId: lease.conversationId };
      let result: BrowserObservation | BrowserInputResult;
      if (request.type === 'input') {
        if (!input || typeof turn !== 'string') return;
        const { token: _, ...command } = request;
        result = await input(command, { ...scope, turnId: turn }, signal);
      } else {
        if(typeof turn!=='string')return;
        result=await observe({type:request.type,...scope,turnId:turn,...(request.type==='tabs'?{mayOpen:true as const}:
          'headless'in request?{headless:request.headless,captureCallKey:request.captureCallKey}:
          request.type==='diagnostic'?{target:request.target,diagnostic:request.diagnostic}:
          {target:request.target,...(lease.allowInput&&request.type==='snapshot'?{allowInput:true}:{}),...(request.find?{find:request.find}:{}),
            ...(request.screenshot?{screenshot:request.screenshot}:{}),
            ...(request.captureCallKey?{captureCallKey:request.captureCallKey}:{})})},signal);
      }
      if (closed || leases.get(request.token) !== lease || activity(lease) !== turn) {
        if (request.type === 'input') { socket.destroy(); return; }
        return respond({ ok: false, error: DENIED });
      }
      if (result.kind !== request.type) {
        if (request.type === 'input') { socket.destroy(); return; }
        return respond({ ok: false, error: OBSERVE_FAILED });
      }
      respond({ ok: true, result });
    } catch(error) {
      if (request.type === 'input') { socket.destroy(); return; }
      const code=request.type==='screenshot'&&!closed&&leases.get(request.token)===lease&&activity(lease)===turn?captureIssue(error):undefined
      respond({ ok: false, error: code?captureText(code):OBSERVE_FAILED });
    } finally {
      lease.observing = false;
      observations--;
    }
  }

  function accept(socket: Socket): void {
    if (closed) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    let buffer = Buffer.alloc(0);
    let received = false;
    let answered = false;
    let inputRequest = false;
    let forcedClose: ReturnType<typeof setTimeout> | undefined;

    const requestAbort = new AbortController();
    let deadline: ReturnType<typeof setTimeout>;

    function respond(reply: ToolReply) {
      if (answered || socket.destroyed) return;
      let payload = JSON.stringify(reply) + '\n';
      if (Buffer.byteLength(payload) > MAX_RESPONSE_BYTES) {
        payload = JSON.stringify({ ok: false, error: 'Результат наблюдения браузера превышает допустимый размер.' }) + '\n';
      }
      answered = true;
      socket.end(payload);
    }

    const timeout = () => {
      requestAbort.abort();
      if (inputRequest && !answered) { socket.destroy(); return; }
      if (answered) {
        socket.destroy();
      } else {
        received = true;
        respond({ ok: false, error: 'Истекло время ожидания наблюдения браузера.' });
        forcedClose = setTimeout(() => socket.destroy(), 500);
      }
    };
    deadline = setTimeout(timeout, REQUEST_TIMEOUT_MS);
    socket.once('error', () => socket.destroy());
    socket.once('close', () => {
      clearTimeout(deadline);
      clearTimeout(forcedClose);
      requestAbort.abort();
      sockets.delete(socket);
    });
    socket.on('data', (data: Buffer) => {
      if (received) return;
      if (buffer.length + data.length > MAX_BROWSER_REQUEST_BYTES) {
        received = true;
        respond({ ok: false, error: BAD_REQUEST });
        return;
      }
      buffer = Buffer.concat([buffer, data]);
      const newline = buffer.indexOf(0x0a);
      if (newline < 0) return;
      received = true;
      if (newline !== buffer.length - 1) {
        respond({ ok: false, error: BAD_REQUEST });
        return;
      }
      const request = parseBrowserLeaseRequest(buffer.subarray(0, newline));
      if(request&&('headless'in request||'screenshot'in request||request.type==='diagnostic')){
        clearTimeout(deadline);
        deadline=setTimeout(timeout,32_000);
      }
      if (request?.type === 'input') {
        inputRequest = true;
        clearTimeout(deadline);
        deadline = setTimeout(timeout, isBrowserNavigationInput(request) ? 44_000 : 32_000);
      }
      void handle(request, socket, respond, requestAbort.signal);
    });
    socket.once('end', () => {
      if (received) return;
      received = true;
      respond({ ok: false, error: BAD_REQUEST });
    });
  }

  async function shutdown(): Promise<void> {
    closed = true;
    for (const lease of leases.values()) lease.release();
    for (const socket of sockets) socket.destroy();
    await starting?.catch(() => undefined);
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    // libuv unlinks its socket on close. Never recursively remove an unexpected entry.
    if(privateDir){try{rmdirSync(privateDir)}catch{}privateDir=undefined}
  }

  function close(): Promise<void> {
    return closing ??= shutdown();
  }

  return { authorize, close };
}
