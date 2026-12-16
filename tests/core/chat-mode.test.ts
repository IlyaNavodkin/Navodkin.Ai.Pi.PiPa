import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { isDesktopRequest, type AgentDefinition, type AgentSettings, type Conversation, type ConversationMode, type Project, type Snapshot } from '../../packages/contracts';
import type { WorkspaceDiagnostics } from '../../packages/contracts/diagnostics';
import type { WorkflowGraph } from '../../packages/contracts/workflow';
import { agentForMode } from '../../packages/core/chat-policy';
import { Core } from '../../packages/core/core';
import { Store } from '../../packages/core/store';

// The actual scheduler, IPC contract, policy and SQLite store run. Only Pi is replaced.
// This fixture can record options or block a completion; it cannot start an external agent.
type Open = ConstructorParameters<typeof Core>[1];
type Options = Parameters<Open>[0];
const base: AgentSettings = { name:'Local reviewer', description:'', avatar:'grid', avatarTone:'dusk', model:'default',
  thinking:'default', instructions:'An existing instruction.', piTools:['read','edit','write'], mcpTools:[] };
const readOnly = ['find','grep','ls','read'];
const windows = process.platform === 'win32';
const ordinaryAsk = windows ? ['ask_human', ...readOnly] : readOnly;
function assertOrdinaryWork(options: Options) {
  assert.equal(options.mode, 'work');
  assert.equal(typeof options.onWorkflow, 'function');
  assert.deepEqual(options.agent?.piTools, windows
    ? ['read', 'grep', 'find', 'ls', 'edit', 'write', 'powershell', 'ask_human', 'subagent']
    : undefined);
  assert.equal(Boolean(options.subagent), windows);
  assert.equal(Boolean(options.onHumanQuestion), windows);
}
const mode = (id: string, version: number, target: ConversationMode) =>
  ({type:'conversation.mode' as const, conversationId:id, expectedVersion:version, mode:target});
async function profile(t: TestContext) {
  const dir=await mkdtemp(join(tmpdir(),'pi-pa-mode-')); t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:3}));
  const root=join(dir,'project'); await mkdir(root); return {dir,root};
}
async function ordinary(core: Core, root: string, agentRevisionId?: string) {
  const project=await core.handle({type:'project.create',root}) as Project;
  return await core.handle({type:'conversation.create',projectId:project.id,agentRevisionId}) as Conversation;
}
const snap = async (core: Core, id: string) => await core.handle({type:'snapshot',conversationId:id}) as Snapshot;
const send = (core: Core, id: string, message: string) => core.handle({type:'turn.send',conversationId:id,requestId:randomUUID(),message});
async function until(predicate:()=>boolean|Promise<boolean>) {
  const end=Date.now()+3500;
  while(!await predicate()){assert.ok(Date.now()<end,'timed out waiting for Core state');await delay(5);}
}
const idle = (core: Core) => until(async()=> (await core.handle({type:'workspace.diagnostics'}) as WorkspaceDiagnostics).pi.idle===1);
function assertNoLeases(o: Options) { assert.equal(o.browser,undefined);assert.equal(o.mcp,undefined);assert.equal(o.skills,undefined);assert.equal(o.subagent,undefined); }

test('closed Ask policy intersects the existing grant, preserves frozen skill context but rejects unapproved executable tools, and leaves the saved revision untouched',()=>{
  const input:AgentSettings={...base,piTools:['read','read','browser','browser_input','browser_navigation','edit','write','powershell','bash','subagent','ask_human','future_tool'],
    mcpTools:['unavailable-tool'],skillCandidateIds:['candidate'],skillSnapshotIds:['snapshot']};
  const before=structuredClone(input), ask=agentForMode(input,'ask');assert.ok(ask);
  assert.deepEqual([...ask.piTools].sort(),['ask_human','read']);assert.deepEqual(ask.mcpTools,[]);
  assert.deepEqual(ask.skillCandidateIds,input.skillCandidateIds);assert.deepEqual(ask.skillSnapshotIds,input.skillSnapshotIds);
  assert.equal(ask.instructions,input.instructions);assert.equal(ask.model,input.model);
  assert.deepEqual(input,before);assert.equal(agentForMode(input,'work'),input);
  assert.deepEqual(agentForMode({...input,piTools:[]},'ask')?.piTools,[]);
  assert.deepEqual([...(agentForMode(undefined,'ask')?.piTools??[])].sort(),readOnly);assert.equal(agentForMode(undefined,'work'),undefined);
});

test('desktop accepts only versioned work/ask requests with a nonempty chat id',()=>{
  const request=mode('local-chat',0,'ask');assert.ok(isDesktopRequest(request));assert.ok(isDesktopRequest({...request,mode:'work'}));
  for(const override of [{mode:'unknown'},{expectedVersion:-1},{expectedVersion:0.5},{expectedVersion:null},{expectedVersion:'0'},{conversationId:''}]) {
    assert.equal(isDesktopRequest({...request,...override}),false);
  }
});

test('an ordinary Work session must close before Ask is committed; no racing input, extension lease or old session is reused',async t=>{
  const {dir,root}=await profile(t), closing=Promise.withResolvers<void>(), finish=Promise.withResolvers<void>();
  const opened:Options[]=[],prompts:number[]=[],closed:number[]=[];
  const core=new Core(dir,async options=>{
    const n=opened.push(options)-1;
    return { async prompt(){prompts.push(n);return {status:'succeeded'};}, async abort(){}, async close(){closed.push(n);if(n===0){closing.resolve();await finish.promise;}} };
  },()=>{});
  try {
    const chat=await ordinary(core,root);assert.equal(chat.mode,'work');assert.equal(chat.modeVersion,0);
    await send(core,chat.id,'first');await idle(core);assertOrdinaryWork(opened[0]);
    const change=core.handle(mode(chat.id,0,'ask'));await closing.promise;
    assert.equal((await snap(core,chat.id)).conversations[0].mode,'work');
    await assert.rejects(send(core,chat.id,'while closing'));await assert.rejects(core.handle(mode(chat.id,0,'ask')));
    assert.equal((await snap(core,chat.id)).turns.length,1);
    finish.resolve();const saved=await change as Conversation;assert.equal(saved.mode,'ask');assert.equal(saved.modeVersion,1);
    // Exact replay is idempotent and does not kick an existing process.
    assert.equal((await core.handle(mode(chat.id,0,'ask')) as Conversation).modeVersion,1);
    await assert.rejects(core.handle(mode(chat.id,0,'work')));
    await assert.rejects(send(core,chat.id,'/skill:not-selected'));
    await send(core,chat.id,'second');await idle(core);assert.deepEqual([...opened[1].agent!.piTools].sort(),ordinaryAsk);
    assert.equal(Boolean(opened[1].onHumanQuestion), windows);
    assert.equal(opened[1].onWorkflow,undefined);
    assertNoLeases(opened[1]);assert.deepEqual(closed,[0]);assert.deepEqual(prompts,[0,1]);
    await core.handle(mode(chat.id,1,'work'));await send(core,chat.id,'third');await idle(core);
    assertOrdinaryWork(opened[2]);assert.deepEqual(closed,[0,1]);assert.deepEqual(prompts,[0,1,2]);
  } finally { finish.resolve();await core.close(); }
});

test('a pinned writable revision remains intact and Ask only passes its pre-existing read permission at dispatch',async t=>{
  const {dir,root}=await profile(t),opened:Options[]=[];
  const core=new Core(dir,async options=>{opened.push(options);return {async prompt(){return {status:'succeeded'}},async abort(){},async close(){}};},()=>{});
  try {
    const stored=await core.handle({type:'agent.save',id:'local-review',expectedVersion:0,settings:base}) as AgentDefinition;
    const published=await core.handle({type:'agent.publish',id:stored.id,expectedVersion:stored.draftVersion}) as AgentDefinition;
    const chat=await ordinary(core,root,published.revisions[0].id);await core.handle(mode(chat.id,0,'ask'));await send(core,chat.id,'review');await idle(core);
    assert.deepEqual(opened[0].agent?.piTools,['read']);assertNoLeases(opened[0]);
    await core.handle(mode(chat.id,1,'work'));await send(core,chat.id,'work');await idle(core);
    assert.equal(opened[1].onWorkflow,undefined);
    assert.deepEqual(opened[1].agent,base);assert.equal((await snap(core,chat.id)).conversations[0].agentRevisionId,published.revisions[0].id);
  } finally { await core.close(); }
});

test('a running and queued turn cannot race a mode change; both keep their original session',async t=>{
  const {dir,root}=await profile(t),finish=Promise.withResolvers<void>();let prompts=0,opens=0;
  const core=new Core(dir,async()=>{opens++;return {async prompt(){if(++prompts===1)await finish.promise;return {status:'succeeded'};},async abort(){finish.resolve()},async close(){finish.resolve()}};},()=>{});
  try {
    const chat=await ordinary(core,root);await send(core,chat.id,'running');await until(()=>prompts===1);await send(core,chat.id,'queued');
    await assert.rejects(core.handle(mode(chat.id,0,'ask')));assert.equal((await snap(core,chat.id)).conversations[0].mode,'work');
    assert.deepEqual((await snap(core,chat.id)).turns.map(x=>x.status),['running','queued']);
    finish.resolve();await until(()=>prompts===2);await idle(core);assert.equal(opens,1);
    assert.equal((await core.handle(mode(chat.id,0,'ask')) as Conversation).modeVersion,1);
  } finally { finish.resolve();await core.close(); }
});

test('an unconfirmed old process close never enables the new mode and fences later dispatch',async t=>{
  const {dir,root}=await profile(t);let opens=0,attempts=0;
  const core=new Core(dir,async()=>{opens++;return {async prompt(){return {status:'succeeded'}},async abort(){},async close(){if(++attempts===1)throw Error('fixture: close not confirmed')}};},()=>{});
  try {
    const chat=await ordinary(core,root);await send(core,chat.id,'prior');await idle(core);await assert.rejects(core.handle(mode(chat.id,0,'ask')));
    const after=(await snap(core,chat.id)).conversations[0];assert.equal(after.mode,'work');assert.equal(after.modeVersion,0);assert.equal(after.runtimeBlocked,true);
    await assert.rejects(core.handle(mode(chat.id,0,'ask')));await assert.rejects(send(core,chat.id,'blocked'));assert.equal(opens,1);
  } finally { await core.close(); }
});

test('a managed workflow chat is read-only even when the caller uses the new mode command',async t=>{
  const {dir,root}=await profile(t);const store=new Store(join(dir,'state.sqlite'));let chatId:string;
  try {
    const project=store.project(root,'Local fixture'),id=randomUUID();store.saveAgent(id,0,{...base,piTools:['read']});
    const agentRevisionId=store.publishAgent(id,1).revisions[0].id;
    const graph:WorkflowGraph={name:'Local workflow',nodes:[
      {id:'start',kind:'start',label:'Start',detail:'',position:{x:0,y:0}},
      {id:'agent',kind:'agent',label:'Agent',detail:'',position:{x:1,y:0},agentRevisionId},
      {id:'end',kind:'end',label:'End',detail:'',position:{x:2,y:0}},
    ],edges:[{id:'one',source:'start',target:'agent',branch:'next'},{id:'two',source:'agent',target:'end',branch:'next'}]};
    const def=randomUUID();store.saveWorkflow(def,0,graph);const revisionId=store.publishWorkflow(def,1).revisions[0].id;
    const run=store.workflowRuns.start({type:'workflow.run.start',projectId:project.id,requestId:randomUUID(),revisionId,input:'local'});
    const turn=store.workflowRuns.advance(run,()=>false)?.event?.turn;assert.ok(turn);chatId=turn.conversationId;
    store.state(turn.id,'running');store.intent(turn.id);store.setConversationRuntimeFence(chatId,'blocked');
  } finally {store.close();}
  const core=new Core(dir,async()=>assert.fail('read-only request opened Pi'),()=>{});
  try { await assert.rejects(core.handle(mode(chatId,0,'ask')),/чтения/);assert.equal((await snap(core,chatId)).conversations[0].mode,'work'); }
  finally {await core.close();}
});

test('forking an Ask chat preserves its restricted mode but starts a fresh optimistic revision',async t=>{
  const {dir,root}=await profile(t),opened:Options[]=[];let clones=0;
  const core=new Core(dir,async options=>{opened.push(options);return {async prompt(){return {status:'succeeded'}},async abort(){},async close(){}};},()=>{},undefined,undefined,undefined,async()=>{clones++;});
  try {
    const source=await ordinary(core,root);await core.handle(mode(source.id,0,'ask'));await send(core,source.id,'fork source');await idle(core);
    const branch=await core.handle({type:'conversation.fork',conversationId:source.id,requestId:randomUUID()});
    assert.ok('status' in branch && branch.status==='succeeded' && 'conversation' in branch);
    const child=branch.conversation;assert.equal(clones,1);assert.notEqual(child.id,source.id);assert.equal(child.mode,'ask');assert.equal(child.modeVersion,0);
    await send(core,child.id,'forked');await idle(core);assert.deepEqual([...opened[1].agent!.piTools].sort(),ordinaryAsk);assertNoLeases(opened[1]);
    const status=await snap(core,source.id);assert.equal(status.conversations.find(c=>c.id===source.id)?.modeVersion,1);
  } finally {await core.close();}
});

test('the actual session dispatch issues no browser or delegation lease for an Ask chat pinned to both capabilities',async t=>{
  const {dir,root}=await profile(t),opened:Options[]=[];let authorizations=0;
  const core=new Core(dir,async options=>{opened.push(options);return {async prompt(){return {status:'succeeded'}},async abort(){},async close(){}};},()=>{},undefined,{
    async authorize(){authorizations++;throw Error('Ask must not request a browser lease');},async close(){}
  });
  try {
    const settings={...base,piTools:['read','browser','browser_input','subagent','ask_human']};
    await core.handle({type:'agent.save',id:'local-caps',expectedVersion:0,settings});
    const pinned=await core.handle({type:'agent.publish',id:'local-caps',expectedVersion:1}) as AgentDefinition;
    const chat=await ordinary(core,root,pinned.revisions[0].id);await core.handle(mode(chat.id,0,'ask'));await send(core,chat.id,'observe');await idle(core);
    assert.equal(authorizations,0);assertNoLeases(opened[0]);assert.deepEqual([...(opened[0].agent?.piTools??[])].sort(),['ask_human','read']);assert.equal(typeof opened[0].onHumanQuestion,'function');
  } finally {await core.close();}
});

test('only a pinned workflow designer in active Work may propose, even after switching modes',async t=>{
  const {dir,root}=await profile(t)
  const opened:Options[]=[]
  const core=new Core(dir,async options=>{
    opened.push(options)
    return {async prompt(){
      if(options.onWorkflow){
        const result=options.onWorkflow('pipa_workflows','catalog',{action:'list'}) as {agents:unknown[]}
        assert.ok(Array.isArray(result.agents))
      }
      return {status:'succeeded'}
    },async abort(){},async close(){}}
  },()=>{})
  try{
    await core.handle({type:'agent.save',id:'designer',expectedVersion:0,settings:{...base,piTools:['workflow_design']}})
    const published=await core.handle({type:'agent.publish',id:'designer',expectedVersion:1}) as AgentDefinition
    const chat=await ordinary(core,root,published.revisions[0].id)
    await send(core,chat.id,'work');await idle(core)
    assert.ok(opened[0].onWorkflow)
    assert.throws(()=>opened[0].onWorkflow!('pipa_workflows','late',{action:'list'}))
    await core.handle(mode(chat.id,0,'ask'));await send(core,chat.id,'ask');await idle(core)
    assert.equal(opened[1].onWorkflow,undefined)
    assert.deepEqual(opened[1].agent?.piTools,[])
    await core.handle(mode(chat.id,1,'work'));await send(core,chat.id,'work again');await idle(core)
    assert.ok(opened[2].onWorkflow)
  }finally{await core.close()}
})
