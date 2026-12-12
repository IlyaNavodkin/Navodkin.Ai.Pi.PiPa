import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import type { AgentDefinition, AgentSettings, Conversation, ConversationMode, Project, Snapshot, Turn } from '../../packages/contracts';
import type { WorkspaceDiagnostics } from '../../packages/contracts/diagnostics';
import type { HumanQuestion, HumanQuestionsResult } from '../../packages/contracts/human-questions';
import { Core } from '../../packages/core/core';
import { createPiRuntime } from '../../packages/pi-adapter/src/runtime';
import { fixtureWorker, workerDirectory } from '../fixtures/worker-test-path';

// Executes the product Core, policy, SQLite, SDK adapter and real stdio child. The leaf
// SDK transport peer has no authorization or model and cannot perform tool activities.
const pinned:AgentSettings={name:'Offline fixture',description:'',avatar:'grid',avatarTone:'dusk',model:'default',thinking:'default',
  instructions:'Immutable fixture instructions.',piTools:['read','edit','write'],mcpTools:[]};
async function fixture(t:TestContext, settings:AgentSettings=pinned) {
  const {root,cwd,agentDir,cleanup}=await workerDirectory();t.after(cleanup);
  const profile=join(root,'profile');await mkdir(profile);
  const runtime=createPiRuntime({workerPath:fixtureWorker,agentDir});
  const load=()=>new Core(profile,runtime.open,()=>{},runtime.models,undefined,undefined,runtime.clone);
  const core=load();
  try {
    const project=await core.handle({type:'project.create',root:cwd}) as Project;
    await core.handle({type:'agent.save',id:'local-sdk',expectedVersion:0,settings});
    const agent=await core.handle({type:'agent.publish',id:'local-sdk',expectedVersion:1}) as AgentDefinition;
    const chat=await core.handle({type:'conversation.create',projectId:project.id,agentRevisionId:agent.revisions[0].id}) as Conversation;
    const audit=async()=>(await readFile(join(cwd,'fixture-transport.jsonl'),'utf8')).trim().split('\n').map(l=>JSON.parse(l));
    return {core,chat,project,cwd,profile,audit,load};
  } catch(error) {await core.close();throw error;}
}
const mode=(core:Core,conversationId:string,expectedVersion:number,mode:ConversationMode)=>
  core.handle({type:'conversation.mode',conversationId,expectedVersion,mode}) as Promise<Conversation>;
const config=(core:Core,conversationId:string,model:string,thinking='off',expectedVersion=0)=>
  core.handle({type:'conversation.config',conversationId,expectedVersion,model:`fixture-adapter/${model}`,thinking}) as Promise<Conversation>;
const request=(conversationId:string,message:string,requestId=randomUUID())=>({type:'turn.send' as const,conversationId,message,requestId});
const snapshot=(core:Core,conversationId:string)=>core.handle({type:'snapshot',conversationId}) as Promise<Snapshot>;
async function waitFor<T>(read:()=>Promise<T|undefined>) {
  const stop=Date.now()+6500;
  for(;;){const value=await read();if(value!==undefined)return value;assert.ok(Date.now()<stop,'Core never reached the expected stable state');await sleep(5);}
}
async function idle(core:Core) {
  await waitFor(async()=>{const d=await core.handle({type:'workspace.diagnostics'}) as WorkspaceDiagnostics;
    return d.pi.idle===1 && d.pi.active===0 && d.turnCounts.queuedOrdinary===0 ? true : undefined;});
}
const prompts=(trace:any[])=>trace.filter(e=>e.op==='prompt');

test('Core uses one SDK worker for confirmed model/thinking and Work–Ask–Work transitions while transcript metadata survives reopening', {timeout:22000}, async t=>{
  const f=await fixture(t);let core=f.core;const id=f.chat.id;
  try {
    await core.handle(request(id,'work before'));await idle(core);
    const model=await config(core,id,'other','default');
    assert.deepEqual(model.config,{version:1,model:'fixture-adapter/other',thinking:'default'});
    assert.deepEqual(model.appliedConfig,{version:1,model:'fixture-adapter/other',thinking:'off'});
    await assert.rejects(config(core,id,'local','low',0));
    const ask=await mode(core,id,0,'ask');assert.equal(ask.mode,'ask');
    await core.handle(request(id,'ask during'));await idle(core);
    await mode(core,id,1,'work');await core.handle(request(id,'work after'));await idle(core);
    const trace=await f.audit(),turns=prompts(trace);
    assert.deepEqual(turns.map(e=>e.tools),[['read','edit','write'],['read'],['read','edit','write']]);
    assert.deepEqual(turns.map(e=>e.model),['local','other','other']);
    const activePid=turns[0].pid;assert.equal(new Set(turns.map(e=>e.pid)).size,1);
    const active=trace.filter(e=>e.pid===activePid);
    assert.deepEqual(active.map(e=>e.op),['open','prompt','configure','rebind','prompt','rebind','prompt']);
    const historical=await snapshot(core,id);assert.deepEqual(historical.turns.map(t=>t.mode),['work','ask','work']);
    await core.close();core=f.load();const after=await snapshot(core,id);assert.deepEqual(after,historical);
    await core.handle(request(id,'work reopened'));await idle(core);
    const latest=prompts(await f.audit()).at(-1);assert.notEqual(latest.pid,activePid);assert.equal(latest.model,'other');
  } finally {await core.close();}
});

test('Core persists a lost SDK turn as unknown with its partial text and never replays it on reconnect', {timeout:16000}, async t=>{
  const f=await fixture(t);let core=f.core;const cmd=request(f.chat.id,'close-transport');
  try {
    const initial=await core.handle(cmd) as Turn;
    const lost=await waitFor(async()=>{const hit=(await snapshot(core,f.chat.id)).turns.find(turn=>turn.id===initial.id);
      return hit?.status==='interrupted'?hit:undefined;});
    assert.equal(lost.text,'fixture delta before exit');assert.equal(lost.mode,'work');
    await core.close();core=f.load();const replay=await core.handle(cmd) as Turn;
    assert.equal(replay.id,initial.id);assert.equal(replay.status,'interrupted');
    await assert.rejects(core.handle(request(f.chat.id,'must not continue an unknown turn')));
    assert.deepEqual(prompts(await f.audit()).map(e=>e.content),['close-transport']);
  } finally {await core.close();}
});

test('SDK operator input reaches Core through its occurrence ledger and cannot affect a later prompt after it is resolved', {timeout:16000}, async t=>{
  const f=await fixture(t,{...pinned,piTools:['read','ask_human']});const {core,chat}=f;
  const latestQuestion=async()=>{const v=await core.handle({type:'human.questions.list',conversationId:chat.id}) as HumanQuestionsResult;
    return v.kind==='human_questions'?v.questions[0]:undefined;};
  try {
    await core.handle(request(chat.id,'operator-answer'));
    const q=await waitFor<HumanQuestion>(async()=>{const pending=await latestQuestion();return pending?.status==='pending'?pending:undefined;});
    const reply={type:'human.question.decide',conversationId:chat.id,questionId:q.id,expectedVersion:q.version,requestId:randomUUID(),decision:{kind:'answer',text:'Local fixture response'}} as const;
    await core.handle(reply);await idle(core);assert.equal((await latestQuestion())?.status,'answered');
    const duplicate=await core.handle(reply) as HumanQuestionsResult;assert.equal(duplicate.kind,'human_question');
    assert.equal((await snapshot(core,chat.id)).turns[0].status,'succeeded');
    await core.handle(request(chat.id,'after operator'));await idle(core);
    assert.deepEqual((await snapshot(core,chat.id)).turns.map(turn=>turn.status),['succeeded','succeeded']);
  } finally {await core.close();}
});

for(const fault of ['partial','stale','lost'] as const) test(`Core never dispatches into a ${fault} config, keeps desired intent and reconciles before sending queued work`, {timeout:18000}, async t=>{
  const f=await fixture(t);let core=f.core;const id=f.chat.id;
  try {
    await core.handle(request(id,'before configure'));await idle(core);
    const accepted=await config(core,id,'other','low');assert.equal(accepted.appliedConfig?.version,1);
    const running=config(core,id,fault,'high',1);void running.catch(()=>{});
    await waitFor(async()=> (await f.audit()).some(e=>e.op==='configure'&&e.revision===2)?true:undefined);
    const queued=await core.handle(request(id,'after reconciliation')) as Turn;
    if(fault!=='stale')assert.equal(queued.status,'queued');
    const pending=await running;assert.equal(pending.config?.model,`fixture-adapter/${fault}`);assert.equal(pending.config?.version,2);
    assert.equal(pending.appliedConfig?.version,1);
    await idle(core);
    const trace=await f.audit(),sent=prompts(trace);assert.deepEqual(sent.map(e=>e.content),['before configure','after reconciliation']);
    assert.notEqual(sent[0].pid,sent[1].pid);assert.equal(sent[1].model,fault);
    const oldClose=trace.findIndex(e=>e.pid===sent[0].pid&&e.op==='close');
    if(fault!=='lost')assert.ok(oldClose>=0&&oldClose<trace.indexOf(sent[1]));
    await core.close();core=f.load();const state=await snapshot(core,id);
    assert.equal(state.conversations[0].appliedConfig?.version,2);
    assert.deepEqual(state.turns.map(t=>t.status),['succeeded','succeeded']);
  } finally {await core.close();}
});

test('a worker that still reports a write grant after a Work→Ask transition is retired before dispatch and never commits Ask', {timeout:16000}, async t=>{
  const f=await fixture(t,{...pinned,instructions:'fixture-residual-write'});const {core,chat}=f;
  try {
    await core.handle(request(chat.id,'authorized work'));await idle(core);
    await assert.rejects(mode(core,chat.id,0,'ask'));
    const after=await snapshot(core,chat.id);assert.equal(after.conversations[0].mode,'work');
    assert.equal(after.conversations[0].modeVersion,0);assert.deepEqual(after.modeChanges??[],[]);
    const trace=await f.audit();const first=prompts(trace)[0];
    assert.ok(trace.some(e=>e.pid===first.pid&&e.op==='close'));
    assert.deepEqual(prompts(trace).map(e=>e.content),['authorized work']);
  } finally {await core.close();}
});
