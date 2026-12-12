import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../../packages/core/store.js';
import { test } from 'node:test';
import { makeCoreWorkerFixture, until } from './fixtures/core-worker-harness.mjs';

const initialModel='local-fixture/example', secondModel='local-fixture/second';
const settings={name:'Local verification agent',description:'',avatar:'grid',avatarTone:'dusk',model:'default',thinking:'default',
  instructions:'Keep the original note unchanged.',piTools:['read','write'],mcpTools:[]};
const cfg=(id,model,thinking,expectedVersion,retry=false)=>({type:'conversation.config',conversationId:id,model,thinking,expectedVersion,...(retry?{retry:true}:{})});
const switchMode=(id,mode,expectedVersion)=>({type:'conversation.mode',conversationId:id,mode,expectedVersion});
const turn=(id,message)=>({type:'turn.send',conversationId:id,requestId:randomUUID(),message});
const snapshot=(client,conversationId)=>client.request({type:'snapshot',conversationId});
async function readChat(client,id){return (await snapshot(client,id)).conversations.find(c=>c.id===id);}
async function waitTurn(client,id,turnId,status){return until(async()=>{const found=(await snapshot(client,id)).turns.find(t=>t.id===turnId);return found?.status===status?found:undefined;});}
async function idle(client){await until(async()=>{const d=await client.request({type:'workspace.diagnostics'});return d.pi.active===0&&d.pi.idle===1;});}
const prompts=trace=>trace.filter(e=>e.kind==='prompt');
async function create(t,agentSettings=settings) {
  const f=await makeCoreWorkerFixture(t),core=f.start();
  const project=await core.request({type:'project.create',root:f.project});
  await core.request({type:'agent.save',id:'local-verification',expectedVersion:0,settings:agentSettings});
  const approved=await core.request({type:'agent.publish',id:'local-verification',expectedVersion:1});
  const chat=await core.request({type:'conversation.create',projectId:project.id,agentRevisionId:approved.revisions[0].id});
  await core.request(cfg(chat.id,initialModel,'low',0));
  const first=turn(chat.id,'initial confirmed prompt');const firstTurn=await core.request(first);
  await waitTurn(core,chat.id,firstTurn.id,'succeeded');await idle(core);
  assert.deepEqual((await readChat(core,chat.id)).appliedConfig,{model:initialModel,thinking:'low',version:1});
  return {...f,core,chat,first,firstTurn};
}

test('actual Core+SDK entry: true preflight rejection persists without a second setter or automatic approval, explicit exact retry resumes', {timeout:24_000}, async t=>{
  const f=await create(t);const {core,chat:{id}}=f;const request=cfg(id,secondModel,'high',1);
  await f.injectFault({point:'preflight-model',behavior:'reject'});
  const rejected=await core.request(request);
  assert.equal(rejected.config?.model,secondModel);assert.equal(rejected.config?.version,2);
  assert.equal(rejected.appliedConfig?.version,1);assert.equal(rejected.configState,'rejected');
  const originalTrace=await f.readTrace();
  assert.equal(originalTrace.filter(e=>e.kind==='fixture-fault'&&e.point==='preflight-model').length,1);
  const replay=await core.request(request);assert.equal(replay.configState,'rejected');assert.equal(replay.config?.version,rejected.config.version);
  await assert.rejects(core.request(turn(id,'not approved')));
  const staleRetry=await core.request(cfg(id,secondModel,'high',1,true)).catch(()=>undefined);
  if(staleRetry){assert.equal(staleRetry.configState,'rejected');assert.equal(staleRetry.config?.version,2);}
  await assert.rejects(core.request(cfg(id,initialModel,'low',2,true)));
  assert.deepEqual(prompts(await f.readTrace()),prompts(originalTrace));
  await core.close();const reconnected=f.start();const saved=await readChat(reconnected,id);
  assert.equal(saved.configState,'rejected');assert.equal(saved.appliedConfig?.version,1);
  await assert.rejects(reconnected.request(turn(id,'not approved after restart')));
  const retry=await reconnected.request(cfg(id,secondModel,'high',saved.config.version,true));
  assert.equal(retry.config?.model,secondModel);
  const next=await reconnected.request(turn(id,'explicitly retried'));await waitTurn(reconnected,id,next.id,'succeeded');await idle(reconnected);
  assert.equal((await readChat(reconnected,id)).configState,undefined);
  assert.deepEqual(prompts(await f.readTrace()).map(p=>[p.input,p.model,p.thinking]),[
    ['initial confirmed prompt','example','low'],['explicitly retried','second','high'],
  ]);
});

for(const behavior of ['throw-partial','throw-unchanged','exit']) test(`actual SDK setter ${behavior}: persist unconfirmed intent and only dispatch after a fresh exact open, never replay a confirmed prior turn`,{timeout:24_000},async t=>{
  const f=await create(t);const {core,chat:{id}}=f;
  await f.injectFault({point:'set-model',behavior});
  const recovering=await core.request(cfg(id,secondModel,'high',1));
  assert.equal(recovering.config?.model,secondModel);assert.equal(recovering.config?.version,2);
  assert.equal(recovering.appliedConfig?.version,1);assert.equal(recovering.configState,'recovering');
  const replay=await core.request(f.first);assert.equal(replay.id,f.firstTurn.id);assert.equal(replay.status,'succeeded');
  assert.equal(prompts(await f.readTrace()).length,1);
  const fresh=await core.request(turn(id,'safe fresh work'));await waitTurn(core,id,fresh.id,'succeeded');await idle(core);
  const live=await readChat(core,id);
  assert.deepEqual(live.appliedConfig,{model:secondModel,thinking:'high',version:2});assert.equal(live.configState,undefined);
  const observed=prompts(await f.readTrace());assert.notEqual(observed[0].pid,observed[1].pid);
  assert.deepEqual(observed.map(p=>[p.input,p.model]),[['initial confirmed prompt','example'],['safe fresh work','second']]);
  await core.close();const restarted=f.start(), persisted=await readChat(restarted,id);
  assert.deepEqual(persisted.appliedConfig,live.appliedConfig);assert.equal(persisted.configState,undefined);
});

test('one failed SDK reopening produces a durable paused state instead of trying an older model, silently repeating work or spinning', {timeout:24_000}, async t=>{
  const f=await create(t);const {core,chat:{id}}=f;
  await f.injectFault([{point:'set-model',behavior:'throw-partial'},{point:'open',behavior:'refuse'}]);
  assert.equal((await core.request(cfg(id,secondModel,'high',1))).configState,'recovering');
  await core.request(turn(id,'wait for a verified recovery'));
  const paused=await until(async()=>{const chat=await readChat(core,id);return chat?.configState==='recovery_failed'?chat:undefined;});
  assert.equal(paused.config?.version,2);assert.equal(paused.appliedConfig?.version,1);
  await assert.rejects(core.request(turn(id,'do not replay')));
  assert.equal(prompts(await f.readTrace()).length,1);
  const faults=(await f.readTrace()).filter(e=>e.kind==='fixture-fault');
  assert.equal(faults.filter(e=>e.point==='open').length,1);
  await core.close();const restarted=f.start();assert.equal((await readChat(restarted,id)).configState,'recovery_failed');
  await assert.rejects(restarted.request(turn(id,'still paused after restart')));
  assert.equal(prompts(await f.readTrace()).length,1);
});

test('Ask→Work without a successful SDK rebind does not grant old or new write capability on a later Ask turn', {timeout:24_000}, async t=>{
  const f=await create(t);const {core,chat:{id}}=f;
  const ask=await core.request(switchMode(id,'ask',0));assert.equal(ask.mode,'ask');assert.equal(ask.modeVersion,1);
  const before=await core.request(turn(id,'ask before unconfirmed Work'));await waitTurn(core,id,before.id,'succeeded');await idle(core);
  await f.injectFault({point:'open',behavior:'refuse'});
  await assert.rejects(core.request(switchMode(id,'work',1)));
  assert.equal((await readChat(core,id)).mode,'ask');assert.equal((await readChat(core,id)).modeVersion,1);
  assert.deepEqual((await snapshot(core,id)).modeChanges.map(e=>e.mode),['ask']);
  const after=await core.request(turn(id,'ask after unconfirmed Work'));await waitTurn(core,id,after.id,'succeeded');await idle(core);
  const observed=prompts(await f.readTrace());assert.deepEqual(observed.map(p=>p.tools),[['read','write'],['read'],['read']]);
  assert.notEqual(observed[1].pid,observed[2].pid);
});

test('same name is not same authority: Ask rebinds SDK read to the real bounded executor and removes every unapproved tool', {timeout:24_000}, async t=>{
  const f=await create(t,{...settings,piTools:['read']});const {core,chat:{id}}=f;
  const inProject='Approved text in the project',outsideText='Synthetic content outside the selected project';
  const foreign=join(f.dir,'outside.txt');await writeFile(join(f.project,'local.txt'),inProject);await writeFile(foreign,outsideText);
  await core.request(switchMode(id,'ask',0));
  const interpret=async(tool,args)=>{
    const message='fixture-inspection:'+JSON.stringify({tool,args});
    const sent=await core.request(turn(id,message));await waitTurn(core,id,sent.id,'succeeded');await idle(core);
  };
  await interpret('read',{path:'local.txt'});await interpret('read',{path:foreign});
  for(const name of ['write','edit','powershell','browser_snapshot','browser_click','mcp_fixture_only','subagent','future_fixture_tool']) {
    await interpret(name,{path:'local.txt',content:'unchanged'});
  }
  await core.request(switchMode(id,'work',1));
  await interpret('read',{path:'local.txt'});
  const trace=await f.readTrace(),proof=trace.filter(x=>x.kind==='sdk-open');
  assert.deepEqual(proof.map(r=>r.toolSources.read),['builtin','sdk','builtin']);
  assert.equal(new Set(proof.map(r=>r.pid)).size,1);assert.equal(new Set(proof.map(r=>r.sessionId)).size,1);
  const actions=trace.filter(e=>e.kind==='fixture-inspection');
  assert.equal(actions[0].invoked,true);assert.equal(actions[0].isError,false);assert.equal(actions[0].text,inProject);
  assert.equal(actions[1].invoked,true);assert.equal(actions[1].isError,true);assert.ok(!actions[1].text.includes(outsideText));
  assert.ok(actions.slice(2,-1).every(row=>row.invoked===false&&row.allowed===false));assert.equal(actions.at(-1).source,'builtin');
});

test('a same-name stock read reported by the SDK is insufficient to confirm an Ask binding or dispatch after restart', {timeout:24_000}, async t=>{
  const f=await create(t,{...settings,piTools:['read']});const {core,chat:{id}}=f;
  await core.request(switchMode(id,'ask',0));await core.close();const reconnected=f.start();
  assert.equal((await readChat(reconnected,id)).mode,'ask');
  await f.injectFault({point:'open',behavior:'stock-same-name'});
  const denied=await reconnected.request(turn(id,'no stock reads in Ask'));await waitTurn(reconnected,id,denied.id,'failed');
  assert.equal((await readChat(reconnected,id)).mode,'ask');
  const trace=await f.readTrace();assert.ok(trace.some(e=>e.kind==='fixture-fault'&&e.behavior==='stock-same-name'));
  assert.deepEqual(prompts(trace).map(e=>e.input),['initial confirmed prompt']);
});

test('the persisted origin of an interrupted setter blocks dispatch after Core reload instead of assuming the previous worker stopped', {timeout:24_000}, async t=>{
  const f=await create(t);const {core,chat:{id}}=f;await core.close();
  // Simulate the precise durable cutoff after recording desired config plus writer fence, before the ack arrives.
  const disk=new Store(join(f.profile,'state.sqlite'));
  try {
    const inFlight=disk.configureConversation(id,1,secondModel,'high',true);
    assert.equal(inFlight.configState,'applying');assert.equal(inFlight.appliedConfig?.version,1);
    disk.enqueue(id,'durable-r3-buffered','queued before Core exited',[]);
  } finally {disk.close();}
  const resumed=f.start(),recovered=await readChat(resumed,id);
  assert.equal(recovered.config?.version,2);assert.equal(recovered.appliedConfig?.version,1);
  assert.equal(recovered.configState,'recovering');assert.equal(recovered.runtimeBlocked,true);
  await assert.rejects(resumed.request(turn(id,'no new work before reconciliation')));
  await assert.rejects(resumed.request(switchMode(id,'ask',0)));
  assert.deepEqual((await snapshot(resumed,id)).turns.map(t=>t.status),['succeeded','queued']);
  assert.deepEqual(prompts(await f.readTrace()).map(p=>p.input),['initial confirmed prompt']);
});

function persistedMode(profile,id) {
  const db=new DatabaseSync(join(profile,'state.sqlite'),{readOnly:true});
  try {return db.prepare('SELECT mode,mode_version,runtime_fence FROM conversations WHERE id = ?').get(id);}
  finally {db.close();}
}
const waitAtRebind=f=>until(async()=> (await f.readTrace()).some(e=>e.kind==='fixture-fault'&&e.point==='open'&&e.behavior==='hold'));

test('a held Work→Ask rebind is durably fenced before the SDK changes and commits the mode and fence in one verified transition', {timeout:24_000},async t=>{
  const f=await create(t);const {core,chat:{id}}=f;let released=false;
  try {
    await f.injectFault({point:'open',behavior:'hold'});
    const request=switchMode(id,'ask',0);const transition=core.request(request);void transition.catch(()=>{});
    await waitAtRebind(f);
    assert.deepEqual({...persistedMode(f.profile,id)},{mode:'work',mode_version:0,runtime_fence:'closing'});
    assert.equal((await snapshot(core,id)).modeChanges,undefined);
    await assert.rejects(core.request(turn(id,'not while inspecting a changed worker')));
    await assert.rejects(core.request(request));
    await f.releaseFault();released=true;const adopted=await transition;
    assert.equal(adopted.mode,'ask');assert.equal(adopted.modeVersion,1);
    assert.deepEqual({...persistedMode(f.profile,id)},{mode:'ask',mode_version:1,runtime_fence:null});
    assert.deepEqual((await snapshot(core,id)).modeChanges.map(e=>e.mode),['ask']);
    const after=await core.request(turn(id,'continue only with verified Ask'));
    await waitTurn(core,id,after.id,'succeeded');const seen=prompts(await f.readTrace());
    assert.deepEqual(seen.map(p=>p.tools),[['read','write'],['read']]);assert.equal(seen[0].pid,seen[1].pid);
  } finally {if(!released)await f.releaseFault().catch(()=>{});}
});

test('abrupt Core exit during an actual SDK rebind preserves its fence; the next Core grants no new tools or turn', {timeout:24_000},async t=>{
  const f=await create(t);const {core,chat:{id}}=f;let released=false;
  try {
    await f.injectFault({point:'open',behavior:'hold'});
    const switchRequest=switchMode(id,'ask',0);const interrupted=assert.rejects(core.request(switchRequest));
    await waitAtRebind(f);assert.equal(persistedMode(f.profile,id)?.runtime_fence,'closing');
    await core.simulateCrash();await interrupted;
    const resumed=f.start(),saved=await readChat(resumed,id);
    assert.equal(saved.mode,'work');assert.equal(saved.modeVersion,0);assert.equal(saved.runtimeBlocked,true);
    assert.equal(persistedMode(f.profile,id)?.runtime_fence,'blocked');
    await assert.rejects(resumed.request(switchRequest));
    await assert.rejects(resumed.request(turn(id,'not allowed yet on restart')));
    assert.deepEqual((await snapshot(resumed,id)).modeChanges??[],[]);
    assert.deepEqual(prompts(await f.readTrace()).map(p=>p.input),['initial confirmed prompt']);
    // Let the old mocked SDK method leave its hold. It cannot change the new Core's decision.
    await f.releaseFault();released=true;
    assert.equal((await readChat(resumed,id)).runtimeBlocked,true);
  } finally {if(!released)await f.releaseFault().catch(()=>{});}
});
