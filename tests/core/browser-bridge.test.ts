import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createConnection } from 'node:net';
import { test } from 'node:test';
import type { BrowserElementToolInput, BrowserInputReply, BrowserInputResult, BrowserObservation, BrowserObserveReply,
  BrowserObserveRequest, BrowserToolInput } from '../../packages/contracts/browser';
import { createBrowserBridge, type BrowserLease } from '../../packages/core/browser-bridge';

const desktopOnly = {skip:!['win32','darwin','linux'].includes(process.platform)};
const document = { documentId:randomUUID(), url: 'https://example.test/', title: 'Local fixture' };
const target={tabId:randomUUID(),documentId:document.documentId};
const captureCallKey='e'.repeat(64);
const snapshot: BrowserObservation = { ...document, kind:'snapshot',...target,snapshotId:randomUUID(),items: [{ role: 'heading', name: 'Example' }] };
const screenshot: BrowserObservation = { ...document, kind:'screenshot',...target,screenshotId:'30000000-0000-0000-0000-000000000001',captureId:'30000000-0000-0000-0000-000000000001',width:1,height:1 };

function send<Reply = BrowserObserveReply>(lease: BrowserLease, request: unknown): Promise<Reply> {
  return exchange<Reply>(lease.env.PIPA_BROWSER_ENDPOINT, JSON.stringify(request) + '\n');
}

function exchange<Reply = BrowserObserveReply>(endpoint: string, wire: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path: endpoint });
    socket.setEncoding('utf8');
    socket.setTimeout(8000, () => socket.destroy(new Error('Fixture client timed out.')));
    let response = '';
    socket.once('connect', () => socket.write(wire));
    socket.on('data', (data: string) => {
      response += data;
      const newline = response.indexOf('\n');
      if (newline < 0) return;
      try {
        resolve(JSON.parse(response.slice(0, newline)) as Reply);
      } catch (error) {
        reject(error);
      } finally {
        socket.destroy();
      }
    });
    socket.once('error', reject);
    socket.once('close', () => reject(new Error('Pipe closed without a response.')));
  });
}

const click: BrowserElementToolInput = {
  type: 'input', target: { tabId: randomUUID(), documentId: randomUUID(), snapshotId: randomUUID(), ref: 'e1' },
  operation: { kind: 'click' },
};
const applied: BrowserInputResult = { kind: 'input', actionId: randomUUID(), outcome: 'applied', message: 'Fixture applied' };

test('project file rights are checked independently for browser transfers',desktopOnly,async()=>{
  const calls:string[]=[]
  const bridge=createBrowserBridge(async()=>snapshot,async request=>{calls.push(request.operation.kind);return applied})
  try{
    const scope={projectId:'p',conversationId:'c',active:()=> 'turn',allowInput:true,allowNavigation:true}
    const reader=await bridge.authorize({...scope,allowFileRead:true})
    const writer=await bridge.authorize({...scope,allowFileWrite:true})
    const invoke=(lease:BrowserLease,operation:BrowserToolInput['operation'])=>send<BrowserInputReply>(lease,{
      type:'input',target:operation.kind==='files-get'?target:click.target,operation,token:lease.env.PIPA_BROWSER_TOKEN})
    for(const kind of ['upload','drop'] as const){
      assert.equal((await invoke(writer,{kind,paths:['a.txt']})).ok,false)
      assert.equal((await invoke(reader,{kind,paths:['a.txt']})).ok,true)
    }
    const save={kind:'files-get',fileId:randomUUID(),path:'copy.bin'} as const
    assert.equal((await invoke(reader,save)).ok,false)
    assert.equal((await invoke(writer,save)).ok,true)
    assert.deepEqual(calls,['upload','drop','files-get'])
  }finally{await bridge.close()}
})

test('diagnostics require current browser access and accept only scoped operations', desktopOnly, async () => {
  const calls:BrowserObserveRequest[]=[]
  const bridge=createBrowserBridge(async request=>{
    calls.push(request)
    return {kind:'diagnostic',...target,op:request.diagnostic!.op,data:{entries:[]}}
  })
  try{
    const scope={projectId:'project',conversationId:'chat',active:()=> 'turn'}
    const denied=await bridge.authorize(scope)
    const allowed=await bridge.authorize({...scope,allowNavigation:true})
    const invoke=(lease:BrowserLease,diagnostic:unknown,extra={})=>send(lease,{
      type:'diagnostic',token:lease.env.PIPA_BROWSER_TOKEN,target,diagnostic,...extra})
    assert.equal((await invoke(denied,{op:'console'})).ok,false)
    assert.equal((await invoke(allowed,{op:'console'},{turnId:'other'})).ok,false)
    for(const args of [{op:'evaluate'},{op:'cpu.start',id:randomUUID()},{op:'network.get'},
      {op:'heap.object',id:randomUUID(),objectId:'text'},{op:'heap.query',id:randomUUID(),query:' '},
      {op:'frames',frameId:2},{op:'trace.stop',id:'invalid'},{op:'audit',script:'x'}])
      assert.equal((await invoke(allowed,args)).ok,false)
    assert.equal((await invoke(allowed,{op:'console'})).ok,true)
    assert.deepEqual(calls,[{type:'diagnostic',projectId:'project',conversationId:'chat',turnId:'turn',target,diagnostic:{op:'console'}}])
  }finally{await bridge.close()}
})

test('requires a separate capability and derives browser input scope from the authorized turn', desktopOnly, async () => {
  const calls: unknown[] = [];
  const bridge = createBrowserBridge(async () => snapshot, async (request, scope) => {
    calls.push({ request, scope });
    return applied;
  });
  try {
    let active: string | false = false;
    const scoped = { projectId: 'p-one', conversationId: 'c-one', active: () => active };
    const readOnly = await bridge.authorize(scoped);
    const managed = await bridge.authorize({ ...scoped, allowInput: true });
    const wired = { ...click, token: managed.env.PIPA_BROWSER_TOKEN };
    assert.equal((await send<BrowserInputReply>(managed, wired)).ok, false);
    active = 'turn-a';
    assert.equal((await send<BrowserInputReply>(readOnly, { ...click, token: readOnly.env.PIPA_BROWSER_TOKEN })).ok, false);
    assert.equal((await send<BrowserInputReply>(managed, { ...wired, turnId: 'turn-b' })).ok, false);
    assert.equal((await send<BrowserInputReply>(managed, { ...wired, operation: { kind: 'click', selector: 'button' } })).ok, false);
    assert.deepEqual(await send<BrowserInputReply>(managed, wired), { ok: true, result: applied });
    assert.deepEqual(calls, [{ request: click, scope: { projectId: 'p-one', conversationId: 'c-one', turnId: 'turn-a' } }]);
  } finally {
    await bridge.close();
  }
});

test('grants tab discovery and navigation separately from element and screenshot input', desktopOnly, async () => {
  const target = { tabId: randomUUID(), documentId: randomUUID() };
  const tabs: BrowserObservation = { kind: 'tabs', ...target, tabs: [{ id: target.tabId, title: '', url: '' }] };
  const navigate: BrowserToolInput = { type: 'input', target, operation: { kind: 'navigate', url: 'https://example.test/?q=pi' } };
  const press: BrowserToolInput = { ...click, operation: { kind: 'press', key: 'Escape' } };
  const scroll: BrowserToolInput = { type: 'input', target, operation: { kind: 'scroll', deltaY: 420 } };
  const pointer = { ...target, screenshotId: randomUUID() };
  const clickAt: BrowserToolInput = { type: 'input', target: pointer, operation: { kind: 'click-at', x: 1, y: 2 } };
  const drag: BrowserToolInput = { type: 'input', target: pointer, operation: { kind: 'drag', points: [{ x: 1, y: 2 }, { x: 8, y: 9 }] } };
  const calls: unknown[] = [];
  const bridge = createBrowserBridge(async request => {
    calls.push(request);
    return tabs;
  }, async (request, scope) => {
    calls.push({ request, scope });
    return applied;
  });
  try {
    const identity = { projectId: 'p-one', conversationId: 'c-one' };
    const scope = { ...identity, active: () => 'turn-a' };
    const existing = await bridge.authorize({ ...scope, allowInput: true });
    const updated = await bridge.authorize({ ...scope, allowNavigation: true });
    const discover = (lease: BrowserLease) => send(lease, { type: 'tabs', token: lease.env.PIPA_BROWSER_TOKEN });
    const act = (lease: BrowserLease, tool: BrowserToolInput) => send<BrowserInputReply>(lease, { ...tool, token: lease.env.PIPA_BROWSER_TOKEN });
    assert.equal((await discover(existing)).ok, false);
    assert.equal((await act(existing, navigate)).ok, false);
    assert.equal((await act(updated, click)).ok, false);
    assert.equal((await act(updated, press)).ok, false);
    assert.equal((await act(updated, scroll)).ok, false);
    assert.equal((await act(updated, clickAt)).ok, false);
    assert.equal((await act(updated, drag)).ok, false);
    assert.deepEqual(await act(existing, press), { ok: true, result: applied });
    assert.deepEqual(await act(existing, scroll), { ok: true, result: applied });
    assert.deepEqual(await act(existing, clickAt), { ok: true, result: applied });
    assert.deepEqual(await act(existing, drag), { ok: true, result: applied });
    assert.deepEqual(await discover(updated), { ok: true, result: tabs });
    assert.deepEqual(await act(updated, navigate), { ok: true, result: applied });
    const turnScope = { ...identity, turnId: 'turn-a' };
    assert.deepEqual(calls, [
      { request: press, scope: turnScope }, { request: scroll, scope: turnScope },
      { request: clickAt, scope: turnScope }, { request: drag, scope: turnScope },
      {type:'tabs',...turnScope,mayOpen:true}, { request: navigate, scope: turnScope },
    ]);
  } finally { await bridge.close(); }
});

test('does not report a safe rejection if the turn changes after browser input was forwarded', { ...desktopOnly, timeout: 10_000 }, async () => {
  const started = Promise.withResolvers<AbortSignal>();
  const answer = Promise.withResolvers<BrowserInputResult>();
  const bridge = createBrowserBridge(async () => snapshot, async (_request, _scope, signal) => {
    started.resolve(signal);
    return answer.promise;
  });
  try {
    let active = 'turn-a';
    const lease = await bridge.authorize({ projectId: 'p', conversationId: 'c', active: () => active, allowInput: true });
    const closed = assert.rejects(send<BrowserInputReply>(lease, { ...click, token: lease.env.PIPA_BROWSER_TOKEN }), /closed without a response/i);
    const signal = await started.promise;
    const cancelled = new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    active = 'turn-b';
    answer.resolve(applied);
    await closed;
    await cancelled;
  } finally {
    await bridge.close();
  }
});

test('authenticates observations and derives project and chat only from their lease', desktopOnly, async () => {
  const observed: BrowserObserveRequest[] = [];
  const bridge = createBrowserBridge(async (request) => {
    observed.push(request);
    return request.type === 'snapshot' ? snapshot : screenshot;
  });
  try {
    const [first, second] = await Promise.all([
      bridge.authorize({projectId:'p-one',conversationId:'c-one',allowNavigation:true,active:()=> 'turn-one'}),
      bridge.authorize({projectId:'p-two',conversationId:'c-two',allowNavigation:true,active:()=> 'turn-two'}),
    ]);
    assert.match(first.env.PIPA_BROWSER_ENDPOINT, /^\\\\\.\\pipe\\pipa-browser-/);
    assert.equal(first.env.PIPA_BROWSER_ENDPOINT, second.env.PIPA_BROWSER_ENDPOINT);
    assert.notEqual(first.env.PIPA_BROWSER_TOKEN, second.env.PIPA_BROWSER_TOKEN);
    assert.equal(Buffer.from(first.env.PIPA_BROWSER_TOKEN, 'base64url').length, 32);
    assert.equal((await send(first, { type: 'snapshot', token: 'A'.repeat(43) })).ok, false);
    assert.equal((await send(first, { type: 'snapshot', token: first.env.PIPA_BROWSER_TOKEN, projectId: 'p-two' })).ok, false);
    assert.equal((await send(first, { type: 'click', token: first.env.PIPA_BROWSER_TOKEN })).ok, false);
    assert.equal((await send(first, { type: 'snapshot', token: 'A'.repeat(2048) })).ok, false);
    const line = JSON.stringify({ type: 'snapshot', token: first.env.PIPA_BROWSER_TOKEN }) + '\n';
    assert.equal((await exchange(first.env.PIPA_BROWSER_ENDPOINT, line + line)).ok, false);
    assert.deepEqual(await send(first,{type:'snapshot',token:first.env.PIPA_BROWSER_TOKEN,target}), { ok: true, result: snapshot });
    const search = {type:'snapshot',token:first.env.PIPA_BROWSER_TOKEN,target,find:'Example'};
    for (const find of ['', '  ', 'a'.repeat(181), 'bad\nquery', true, {text:'Example'}]) {
      assert.equal((await send(first, {...search, find})).ok, false);
    }
    assert.equal((await send(first, {...search, conversationId:'c-two'})).ok, false);
    assert.equal((await send(first, {...search, type:'screenshot'})).ok, false);
    assert.deepEqual(await send(first, search), {ok:true, result:snapshot});
    assert.deepEqual(await send(second,{type:'screenshot',token:second.env.PIPA_BROWSER_TOKEN,target,captureCallKey}), { ok: true, result: screenshot });
    assert.deepEqual(observed, [
      {type:'snapshot',projectId:'p-one',conversationId:'c-one',turnId:'turn-one',target},
      {type:'snapshot',projectId:'p-one',conversationId:'c-one',turnId:'turn-one',target,find:'Example'},
      {type:'screenshot',projectId:'p-two',conversationId:'c-two',turnId:'turn-two',target,captureCallKey},
    ]);
  } finally {
    await bridge.close();
  }
});

test('rejects idle access and drops an observation from a previous turn', desktopOnly, async () => {
  const observed = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<BrowserObservation>();
  const bridge = createBrowserBridge(async () => {
    observed.resolve();
    return answer.promise;
  });
  try {
    let active: string | false = false;
    const lease = await bridge.authorize({projectId:'p',conversationId:'c',active:()=>active,allowNavigation:true});
    const request={type:'snapshot',token:lease.env.PIPA_BROWSER_TOKEN,target};
    assert.equal((await send(lease, request)).ok, false);
    active = 'turn-a';
    const pending = send(lease, request);
    await observed.promise;
    active = 'turn-b';
    answer.resolve(snapshot);
    assert.equal((await pending).ok, false);
  } finally {
    await bridge.close();
  }
});

test('revocation closes in-flight sockets and shutdown releases the pipe', desktopOnly, async () => {
  const observed = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<BrowserObservation>();
  const bridge = createBrowserBridge(async () => {
    observed.resolve();
    return answer.promise;
  });
  try {
    const controller = new AbortController();
    const lease = await bridge.authorize({projectId:'p',conversationId:'c',signal:controller.signal,active:()=> 'turn-a',allowNavigation:true});
    const request={type:'snapshot',token:lease.env.PIPA_BROWSER_TOKEN,target};
    const closed = assert.rejects(send(lease, request), /closed without a response/i);
    await observed.promise;
    controller.abort();
    lease.release();
    answer.resolve(snapshot);
    await closed;
    assert.equal((await send(lease, request)).ok, false);
    await bridge.close();
    await assert.rejects(send(lease, request));
    await assert.rejects(bridge.authorize({projectId:'p',conversationId:'c',active:()=> 'turn-a',allowNavigation:true}));
  } finally {
    await bridge.close();
  }
});

test('bounds observation time and does not expose backend errors', desktopOnly, async () => {
  const answer = Promise.withResolvers<BrowserObservation>();
  const bridge = createBrowserBridge(async ({ type }) => {
    if (type === 'screenshot') throw new Error('test internal secret');
    return answer.promise;
  });
  try {
    const lease = await bridge.authorize({projectId:'p',conversationId:'c',active:()=> 'turn-a',allowNavigation:true});
    const token = lease.env.PIPA_BROWSER_TOKEN;
    const refused = await send(lease, {type:'screenshot',token,target,captureCallKey});
    assert.equal(refused.ok, false);
    assert.doesNotMatch(JSON.stringify(refused), /internal secret/);
    const expired = await send(lease, {type:'snapshot',token,target});
    assert.equal(expired.ok, false);
    if (!expired.ok) assert.match(expired.error, /время/i);
  } finally {
    answer.resolve(snapshot);
    await bridge.close();
  }
});

test('rejects an oversized observation before writing it to the pipe', desktopOnly, async () => {
  const bridge = createBrowserBridge(async()=>({...snapshot,items:[{role:'heading',name:'a'.repeat(8*1024*1024)}]}));
  try {
    const lease = await bridge.authorize({projectId:'p',conversationId:'c',active:()=> 'turn-a',allowNavigation:true});
    const response = await send(lease, {type:'snapshot',token:lease.env.PIPA_BROWSER_TOKEN,target});
    assert.equal(response.ok, false);
    if (!response.ok) assert.match(response.error, /размер/i);
  } finally {
    await bridge.close();
  }
});
