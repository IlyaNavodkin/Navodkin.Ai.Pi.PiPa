import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID,createHash} from 'node:crypto';
import {join} from 'node:path';
import {Core} from '../../packages/core/core.ts';
import {Store} from '../../packages/core/store.ts';
import {checkedPng,decodeCapturePng} from '../../packages/core/browser-captures.ts';
import {isCoreRequest,isDesktopRequest} from '../../packages/contracts/index.ts';
import {confirmedBrowserTarget} from '../../packages/contracts/browser.ts';
import {BrowserSessionTabs} from '../../apps/desktop/main/browser-session-tabs.ts';
import {auditToolInput,auditToolOutput} from '../../packages/pi-adapter/src/tool-audit-projection.ts';
import {ChatActivity} from '../../packages/pi-adapter/src/chat-activity.ts';
import {parseBrowserLeaseRequest} from '../../packages/core/browser-bridge.ts';
import {fixturePng} from './fixtures/browser-capture-png.mjs';
import {makeCoreWorkerFixture,until} from './fixtures/core-worker-harness.mjs';

test('Browser command parser rejects ambient active page, unknown methods and malformed screenshot receipt keys',()=>{
  const token='a'.repeat(43),target={tabId:randomUUID(),documentId:randomUUID()},captureCallKey='b'.repeat(64);
  assert.deepEqual(parseBrowserLeaseRequest(Buffer.from(JSON.stringify({type:'tabs',token}))),{type:'tabs',token});
  for(const denied of [{type:'snapshot',token},{type:'screenshot',token,target},
    {type:'screenshot',token,target,captureCallKey:'not-key'},
    {type:'snapshot',token,target:{...target,extra:1}},{type:'unsupported',token,target}]){
    assert.equal(parseBrowserLeaseRequest(Buffer.from(JSON.stringify(denied))),undefined);
  }
  const explicit={type:'screenshot',token,target,captureCallKey};
  assert.deepEqual(parseBrowserLeaseRequest(Buffer.from(JSON.stringify(explicit))),explicit);
});

test('registry cannot route by focus alone, by another chat or by a former document',()=>{
  const registry=new BrowserSessionTabs(2);
  const first={projectId:randomUUID(),conversationId:randomUUID()}, second={...first,conversationId:randomUUID()};
  const tab={id:randomUUID(),documentId:randomUUID()};
  const foreign={id:randomUUID(),documentId:randomUUID()};
  const one=registry.resolve(first,()=>({id:first.projectId,tabs:[tab],activeTabId:tab.id}));
  const two=registry.resolve(second,()=>({id:second.projectId,tabs:[foreign],activeTabId:foreign.id}));
  assert.equal(registry.visible(first,one,tab,{tabId:tab.id,documentId:tab.documentId}),tab);
  assert.equal(registry.visible(second,one,tab,{tabId:tab.id,documentId:tab.documentId}),null);
  assert.equal(registry.visible(first,two,foreign),null);
  assert.equal(registry.visible(first,one,tab,{tabId:tab.id,documentId:randomUUID()}),null);
  assert.equal(registry.visible(first,one,foreign),null);
  assert.throws(()=>registry.resolve({projectId:randomUUID(),conversationId:randomUUID()},()=>two));
});

test('a navigation receipt can replace an extra tabs lookup only for a verified destination',()=>{
  const target={tabId:randomUUID(),documentId:randomUUID()};
  const next={...target,documentId:randomUUID()};
  const request={type:'input',target,operation:{kind:'navigate',url:'http://127.0.0.1:13451/fixture'}};
  assert.deepEqual(confirmedBrowserTarget(request,'applied',next),next);
  for(const [operation,outcome,returned] of [
    [request.operation,'unknown',next],[request.operation,'applied',target],
    [request.operation,'applied',{...next,tabId:randomUUID()}],
    [request.operation,'applied',{...next,address:'unvalidated'}],
    [{kind:'scroll',deltaY:5},'applied',next],
    [{kind:'tab-close',tabId:target.tabId},'applied',next],
  ])assert.equal(confirmedBrowserTarget({...request,operation},outcome,returned),undefined);
});

test('Electron-style 4 KiB IDAT blocks work up to the capture byte limit and still require valid CRCs',()=>{
  // Uncompressed scanlines give a deterministic payload near 768 KiB without private screenshots.
  const png=fixturePng(1000,260,undefined,0);
  assert.ok(png.length>128*4096 && png.length<768*1024);
  assert.equal(checkedPng(png,1000,260),true);
  assert.deepEqual(decodeCapturePng(png.toString('base64'),1000,260),png);
  png[png.length-13]^=1; // Last IDAT CRC, beyond the former 128-chunk cutoff.
  assert.equal(checkedPng(png,1000,260),false);
  assert.equal(checkedPng(fixturePng(1000,263,undefined,0),1000,263),false);
});

test('PNG rejects wrong dimensions, noncanonical encoding, malformed CRC, trailing contents and PNG annotations',()=>{
  const png=fixturePng(),bad=Buffer.from(png);bad[28]^=1;
  assert.ok(checkedPng(png,2,2));
  for(const sample of [bad,Buffer.concat([png,Buffer.from('PRIVATE')]),fixturePng(2,2,'data\0PRIVATE'),Buffer.alloc(900_000)]){
    assert.equal(checkedPng(sample,2,2),false);
  }
  assert.equal(checkedPng(png,7,2),false);
  assert.equal(decodeCapturePng(' '+png.toString('base64'),2,2),undefined);
  assert.deepEqual(decodeCapturePng(png.toString('base64'),2,2),png);
});

test('actual Core runs a shared Work turn, records one local binary receipt and enforces ownership after restart',async t=>{
  const f=await makeCoreWorkerFixture(t);
  let resolvePrompt;
  const gate=new Promise(resolve=>{resolvePrompt=resolve});
  let prompted=false;
  const core=new Core(f.profile,async()=>({
    async prompt(){prompted=true;return gate;},async close(){},async abort(){resolvePrompt({status:'cancelled'});},
  }),()=>{});
  const file=fixturePng();
  const callKey=createHash('sha256').update('synthetic call').digest('hex');
  let input;
  try{
    const project=await core.handle({type:'project.create',root:f.project});
    const chat=await core.handle({type:'conversation.create',projectId:project.id});
    const turn=await core.handle({type:'turn.send',conversationId:chat.id,requestId:randomUUID(),message:'Local fixture screenshot only'});
    await until(()=>prompted);
    input={id:randomUUID(),projectId:project.id,conversationId:chat.id,turnId:turn.id,callKey,
      tabId:randomUUID(),documentId:randomUUID(),width:2,height:2,base64:file.toString('base64')};
    for(const patch of [{projectId:randomUUID()},{conversationId:randomUUID()},{turnId:randomUUID()},{base64:'not png'},{width:9999}])
      assert.throws(()=>core.recordBrowserCapture({...input,...patch}));
    const initial=core.recordBrowserCapture(input);
    assert.deepEqual(core.recordBrowserCapture(input),initial);
    assert.throws(()=>core.recordBrowserCapture({...input,id:randomUUID()}));
    const snap=await core.handle({type:'snapshot',conversationId:chat.id});
    const captures=snap.turns[0].feed.filter(e=>e.kind==='capture');
    assert.equal(captures.length,1);
    assert.equal(captures[0].capture.id,input.id);
    assert.doesNotMatch(JSON.stringify(snap),/imageBase64|iVBORw0/);
    resolvePrompt({status:'succeeded'});
    await until(async()=>{const v=await core.handle({type:'snapshot',conversationId:chat.id});return v.turns[0].status==='succeeded'});
    assert.throws(()=>core.recordBrowserCapture({...input,id:randomUUID(),callKey:'c'.repeat(64)}));
  }finally{resolvePrompt({status:'cancelled'});await core.close();}
  const route={type:'browser.capture.bytes',id:input.id,projectId:input.projectId,conversationId:input.conversationId,turnId:input.turnId};
  assert.equal(isCoreRequest(route),true);assert.equal(isDesktopRequest(route),false);
  const reopened=f.start();
  const scope=await reopened.request(route);
  assert.equal(scope.capture.mime,'image/png');assert.deepEqual(Buffer.from(scope.base64,'base64'),file);
  for(const key of ['id','projectId','conversationId','turnId'])await assert.rejects(reopened.request({...route,[key]:randomUUID()}));
  await assert.rejects(reopened.request({type:'workspace.shelf.change',projectId:input.projectId,id:input.conversationId,kind:'chat',action:'archive'}));
  assert.equal((await reopened.request(route)).capture.id,input.id);
});

test('capture store refuses Ask and leaves no blob or event; fails closed on corrupt-at-rest PNG',async t=>{
  const f=await makeCoreWorkerFixture(t),store=new Store(join(f.profile,'state.sqlite'));
  try{
    const project=store.project(f.project,'Local fixture'),chat=store.newConversation(project.id);
    store.setConversationMode(chat.id,0,'ask');
    const t=store.enqueue(chat.id,randomUUID(),'Ask fixture').turn;
    store.state(t.id,'running');store.intent(t.id);
    const payload={id:randomUUID(),projectId:project.id,conversationId:chat.id,turnId:t.id,
      callKey:'d'.repeat(64),tabId:randomUUID(),documentId:randomUUID(),width:2,height:2,base64:fixturePng().toString('base64')};
    assert.throws(()=>store.recordBrowserCapture(payload));
    assert.throws(()=>store.browserCaptures.read(payload));
    store.state(t.id,'succeeded');store.setConversationMode(chat.id,1,'work');
    const next=store.enqueue(chat.id,randomUUID(),'Work fixture').turn;
    store.state(next.id,'running');store.intent(next.id);
    const work={...payload,turnId:next.id};
    store.recordBrowserCapture(work);
    const {DatabaseSync}=await import('node:sqlite');
    const raw=new DatabaseSync(join(f.profile,'state.sqlite'));
    try{raw.prepare('UPDATE browser_captures SET sha256=? WHERE id=?').run('f'.repeat(64),work.id);}
    finally{raw.close();}
    assert.throws(()=>store.browserCaptures.read(work));
  }finally{store.close();}
});

test('tool payloads expose actual safe typed values and timing, never strings from private arguments/results',()=>{
  const input=auditToolInput('read',{path:'src/README.md',limit:12,offset:4,header:'PRIVATE_HEADER'});
  assert.deepEqual(input,{fields:4,category:'file',file:{kind:'md',conventionalName:'README.md'},offset:4,limit:12,omitted:true});
  assert.deepEqual(auditToolInput('browser_navigate',{url:'http://127.0.0.1:3010/private?secret=PRIVATE_TOKEN'}),
    {fields:1,category:'browser',protocol:'http',destination:'loopback',omitted:true});
  assert.doesNotMatch(JSON.stringify(auditToolInput('write',{path:'/private/keys.env',content:'PRIVATE_CONTENT'})),/PRIVATE|keys/);
  const project=auditToolOutput('browser_snapshot',{content:[{type:'text',text:'PRIVATE_DOM'}],details:{audit:{items:10,url:'PRIVATE_URL'}}});
  assert.deepEqual(project,{parts:1,textParts:1,imageParts:0,textChars:11,items:10,omitted:true});
  const events=[],activity=new ChatActivity(event=>events.push(event));
  activity.noteThinking('start');activity.noteThinking('end');
  activity.tool({type:'tool_execution_start',toolName:'read',toolCallId:'id-conflict',args:{path:'README.md',limit:5}});
  activity.tool({type:'tool_execution_end',toolName:'edit',toolCallId:'id-conflict',isError:false,result:{}});
  assert.equal(events.length,3,'wrong name cannot finish the same ID');
  activity.tool({type:'tool_execution_end',toolName:'read',toolCallId:'id-conflict',isError:true,result:{content:[{type:'text',text:'PRIVATE_ERROR'}]}});
  assert.equal(events[2].id,events[3].id);assert.equal(events[3].failure,'failed');assert.ok(events[3].durationMs>=0);
  assert.ok(events[1].durationMs>=0);
  assert.doesNotMatch(JSON.stringify(events),/PRIVATE|id-conflict/);
});
