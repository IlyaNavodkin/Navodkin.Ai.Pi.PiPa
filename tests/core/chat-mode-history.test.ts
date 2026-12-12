import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import type { Conversation, ConversationForkResult, ConversationMode, Project, Snapshot, Turn } from '../../packages/contracts';
import type { WorkspaceDiagnostics } from '../../packages/contracts/diagnostics';
import { Core } from '../../packages/core/core';

type Publish = ConstructorParameters<typeof Core>[2];
type Event = Parameters<Publish>[0];
const switchMode = (conversationId: string, expectedVersion: number, mode: ConversationMode) =>
  ({ type: 'conversation.mode' as const, conversationId, expectedVersion, mode });
const snapshot = (core: Core, conversationId?: string) => core.handle({ type: 'snapshot', conversationId }) as Promise<Snapshot>;
const message = (core: Core, conversationId: string, text: string) => core.handle({ type:'turn.send', requestId:randomUUID(), conversationId, message:text }) as Promise<Turn>;
async function awaitIdle(core: Core) {
  const deadline = Date.now()+5000;
  for (;;) {
    const { pi, turnCounts } = await core.handle({ type:'workspace.diagnostics' }) as WorkspaceDiagnostics;
    if (pi.idle === 1 && pi.active === 0 && turnCounts.queuedOrdinary === 0) return;
    assert.ok(Date.now()<deadline, 'session did not settle'); await sleep(5);
  }
}
async function profile(t: TestContext) {
  const dir=await mkdtemp(join(tmpdir(),'pi-pa-mode-log-')); const cwd=join(dir,'project'); await mkdir(cwd);
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:3})); return {dir,cwd};
}
const provider: ConstructorParameters<typeof Core>[1] = async () => ({
  async prompt(text,delta) { delta('reply: '+text); return {status:'succeeded'}; }, async abort(){}, async close(){}
});
async function chat(core: Core, root: string): Promise<Conversation> {
  const project = await core.handle({type:'project.create',root}) as Project;
  return await core.handle({type:'conversation.create',projectId:project.id}) as Conversation;
}

test('current mode and immutable audit history are distinct; successful switches emit one event each in global order and survive reopen',async t=>{
  const {dir,cwd}=await profile(t);const events:Event[]=[];let core=new Core(dir,provider,event=>{events.push(event)});
  try {
    const first=await chat(core,cwd),other=await chat(core,cwd);
    await message(core,first.id,'work text');await awaitIdle(core);
    const ask=switchMode(first.id,0,'ask');await core.handle(ask);await core.handle(ask); // duplicate retry
    await core.handle(switchMode(first.id,1,'ask')); // explicit already-Ask is also a no-op
    await assert.rejects(core.handle(switchMode(first.id,0,'work')));
    await message(core,first.id,'ask text');await awaitIdle(core);
    await core.handle(switchMode(first.id,1,'work'));
    const current=await snapshot(core,first.id);
    assert.equal(current.conversations.find(c=>c.id===first.id)?.mode,'work');
    assert.deepEqual(current.turns.map(turn=>[turn.message,turn.mode]),[['work text','work'],['ask text','ask']]);
    const history=current.modeChanges??[];
    assert.deepEqual(history.map(e=>[e.conversationId,e.previousMode,e.mode,e.version,e.inherited]),[[first.id,'work','ask',1,undefined],[first.id,'ask','work',2,undefined]]);
    const announced=events.filter(e=>e.type==='conversation.mode_changed');
    assert.deepEqual(announced.map(e=>e.change),history);
    assert.deepEqual(announced.map(e=>[e.seq,e.conversation.mode,e.conversation.modeVersion]),[[history[0].seq,'ask',1],[history[1].seq,'work',2]]);
    const seq=[current.turns[0].historySeq,history[0].seq,current.turns[1].historySeq,history[1].seq];
    assert.ok(seq.every(n=>typeof n==='number' && n>0));assert.equal(new Set(seq).size,4);
    assert.deepEqual(seq,[...seq].sort((a,b)=>a!-b!));assert.ok(current.watermark>=history[1].seq);
    assert.deepEqual((await snapshot(core,other.id)).modeChanges??[],[]);
    await core.close();core=new Core(dir,provider,()=>{});assert.deepEqual(await snapshot(core,first.id),current);
  } finally {await core.close();}
});

test('fork copies completed turn mode stamps and marks historical switches as inherited without creating new live events',async t=>{
  const {dir,cwd}=await profile(t);const events:Event[]=[];const core=new Core(dir,provider,e=>{events.push(e)},undefined,undefined,undefined,async()=>{});
  try {
    const c=await chat(core,cwd);await message(core,c.id,'before');await awaitIdle(core);
    await core.handle(switchMode(c.id,0,'ask'));await message(core,c.id,'after');await awaitIdle(core);
    const result=await core.handle({type:'conversation.fork',conversationId:c.id,requestId:randomUUID()}) as ConversationForkResult;
    assert.equal(result.status,'succeeded');if(result.status!=='succeeded')return;
    const cloned=result.conversation, source=await snapshot(core,c.id), branch=await snapshot(core,cloned.id);
    assert.equal(cloned.mode,'ask');assert.equal(cloned.modeVersion,0);
    assert.deepEqual(branch.turns.map(t=>[t.message,t.mode]),source.turns.map(t=>[t.message,t.mode]));
    assert.notEqual(branch.turns[0].id,source.turns[0].id);
    const markers=branch.modeChanges??[];assert.equal(markers.length,1);
    assert.deepEqual([markers[0].conversationId,markers[0].previousMode,markers[0].mode,markers[0].inherited],[cloned.id,'work','ask',true]);
    assert.ok(branch.turns[0].historySeq!<markers[0].seq && markers[0].seq<branch.turns[1].historySeq!);
    assert.equal(events.filter(e=>e.type==='conversation.mode_changed').length,1);
    await core.handle(switchMode(cloned.id,0,'work'));
    assert.equal((await snapshot(core,c.id)).modeChanges?.length,1);
    const branchHistory=(await snapshot(core,cloned.id)).modeChanges??[];assert.equal(branchHistory.length,2);
    assert.deepEqual([branchHistory[1].inherited,branchHistory[1].version],[undefined,1]);
  } finally {await core.close();}
});

test('supplemental input inherits the running Ask mode and cannot rewrite the target turn audit',async t=>{
  const {dir,cwd}=await profile(t);const entered=Promise.withResolvers<void>(), finish=Promise.withResolvers<void>();
  const core=new Core(dir,async()=>({
    async prompt(){entered.resolve();await finish.promise;return {status:'succeeded'};},
    canSendInFlight(){return true;}, async sendInFlight(){return 'delivered';},
    async abort(){finish.resolve();},async close(){finish.resolve();}
  }),()=>{});
  try {
    const c=await chat(core,cwd);await core.handle(switchMode(c.id,0,'ask'));
    const parent=await message(core,c.id,'explain');await entered.promise;
    await core.handle({type:'turn.send',requestId:randomUUID(),conversationId:c.id,message:'clarify',inputMode:'steer',targetTurnId:parent.id});
    await assert.rejects(core.handle(switchMode(c.id,1,'work')));
    finish.resolve();await awaitIdle(core);await core.handle(switchMode(c.id,1,'work'));
    const result=await snapshot(core,c.id);
    assert.deepEqual(result.turns.map(t=>[t.status,t.mode]),[['succeeded','ask'],['succeeded','ask']]);
    assert.equal(result.turns[1].targetTurnId,parent.id);
  } finally {finish.resolve();await core.close();}
});
