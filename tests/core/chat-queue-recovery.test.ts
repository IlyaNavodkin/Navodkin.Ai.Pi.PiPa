import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Conversation, ConversationMode, PiActivity, Project, Snapshot, Turn } from '../../packages/contracts';
import { Core } from '../../packages/core/core';
import { Store } from '../../packages/core/store';
import { PiWorkerRetirementError, PiWorkerUnresponsiveError, type PiSession, type PiTurnResult } from '../../packages/pi-adapter/src';

type Prompt = {
  worker: number;
  message: string;
  delta(value: string): void;
  activity?: (value: PiActivity) => void;
  result: ReturnType<typeof Promise.withResolvers<PiTurnResult>>;
};

// Core, Store and the dispatcher all run normally. Only the Pi transport is simulated.
// A PID in this harness is evidence for lifecycle tests, never a process to kill.
async function fixture(t: TestContext, options: {holdFirstClose?: boolean; unconfirmedFirstExit?: boolean; lateFirstExit?: boolean} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pipa-queue-recovery-'));
  const project = join(root, 'project');
  await mkdir(project);
  const profile = join(root, 'profile');
  const prompts: Prompt[] = [];
  const closes: number[] = [];
  const cores: Core[] = [];
  const closing = Promise.withResolvers<void>();
  let firstWorkerExited = false;
  let reportExit: (() => void) | undefined;
  let opened = 0;
  const open = () => {
    const core = new Core(profile, async piOptions => {
      const worker = ++opened;
      let active: Prompt | undefined;
      if (worker === 1 && (options.unconfirmedFirstExit || options.lateFirstExit)) {
        piOptions.onWorkerSpawn?.(process.pid);
        if (options.lateFirstExit) reportExit = () => {
          firstWorkerExited = true;
          piOptions.onWorkerExit?.(process.pid);
        };
      }
      const session: PiSession = {
        prompt(message, delta, activity) {
          active = { worker, message, delta, activity, result: Promise.withResolvers<PiTurnResult>() };
          prompts.push(active);
          return active.result.promise;
        },
        async abort() { active?.result.resolve({status:'cancelled'}); },
        async close() {
          closes.push(worker);
          if (worker === 1 && options.holdFirstClose) await closing.promise;
          active?.result.reject(new Error('Fixture session disconnected'));
          if (worker === 1 && options.unconfirmedFirstExit) throw new PiWorkerRetirementError();
          if (worker === 1 && options.lateFirstExit) {
            if (!firstWorkerExited) throw new PiWorkerRetirementError();
            await closing.promise;
          }
        },
      };
      return session;
    }, () => undefined);
    cores.push(core);
    return core;
  };
  t.after(async () => {
    closing.resolve();
    try {
      for (const core of cores.reverse()) await core.close();
    } finally {
      await rm(root,{recursive:true,force:true,maxRetries:3});
    }
  });
  return {project,profile,prompts,closes,closing,open,reportFirstExit:()=>{assert.ok(reportExit);reportExit();}};
}

async function until(predicate: () => boolean | Promise<boolean>, description: string) {
  const end = Date.now() + 8_000;
  while (!await predicate()) {
    assert.ok(Date.now() < end, `Timed out waiting for ${description}`);
    await delay(10);
  }
}

async function createChat(core: Core, project: string, mode: ConversationMode): Promise<Conversation> {
  const {id} = await core.handle({type:'project.create',root:project}) as Project;
  return await core.handle({type:'conversation.create',projectId:id,mode}) as Conversation;
}

const send = (conversationId: string, message: string) =>
  ({type:'turn.send' as const,conversationId,requestId:randomUUID(),message});
const snapshot = async (core: Core, conversationId: string) =>
  await core.handle({type:'snapshot',conversationId}) as Snapshot;
const chat = async (core: Core, conversationId: string) => {
  const current = (await snapshot(core,conversationId)).conversations.find(item => item.id === conversationId);
  assert.ok(current);
  return current;
};

function recover(current: Conversation, requestId = randomUUID()) {
  assert.ok(current.queueRecovery);
  assert.ok(Number.isInteger(current.queueRecoveryVersion));
  return {type:'chat.recover' as const,conversationId:current.id,requestId,
    version:current.queueRecoveryVersion!,turnIds:[...current.queueRecovery.turnIds]};
}

function turn(state: Snapshot, id: string): Turn {
  const result = state.turns.find(item => item.id === id);
  assert.ok(result);
  return result;
}

test('confirmed provider failure and cancellation dispatch the untouched ordinary queue in FIFO order',async t=>{
  const f=await fixture(t),core=f.open();
  const {id}=await createChat(core,f.project,'work');
  const first=await core.handle(send(id,'first')) as Turn;
  const second=await core.handle(send(id,'second')) as Turn;
  const third=await core.handle(send(id,'third')) as Turn;
  await until(()=>f.prompts.length===1,'first dispatch');
  f.prompts[0].result.resolve({status:'failed',error:'Провайдер подтвердил отказ.'});
  await until(()=>f.prompts.length===2,'second dispatch after known failure');
  assert.equal((await core.handle({type:'turn.abort',conversationId:id,turnId:second.id}) as Turn).status,'cancelling');
  await until(()=>f.prompts.length===3,'third dispatch after confirmed abort');
  f.prompts[2].result.resolve({status:'succeeded'});
  await until(async()=>turn(await snapshot(core,id),third.id).status==='succeeded','third completion');
  const state=await snapshot(core,id);
  assert.deepEqual(f.prompts.map(item=>item.message),['first','second','third']);
  assert.deepEqual([first,second,third].map(item=>turn(state,item.id).status),['failed','cancelled','succeeded']);
  assert.equal((await chat(core,id)).queueRecovery,undefined);
});

test('a confirmed terminal result followed by worker exit does not dispatch the next turn to the retired session',async t=>{
  const f=await fixture(t,{lateFirstExit:true}),core=f.open();
  const {id}=await createChat(core,f.project,'work');
  const first=await core.handle(send(id,'confirmed result')) as Turn;
  await until(()=>f.prompts.length===1,'first dispatch');
  f.prompts[0].result.resolve({status:'succeeded'});
  await until(async()=>turn(await snapshot(core,id),first.id).status==='succeeded','confirmed result');
  f.reportFirstExit();
  f.closing.resolve();
  const second=await core.handle(send(id,'next message')) as Turn;
  await until(()=>f.prompts.length===2,'next message after worker exit');
  assert.deepEqual(f.prompts.map(item=>[item.worker,item.message]),[[1,'confirmed result'],[2,'next message']]);
  f.prompts[1].result.resolve({status:'succeeded'});
  await until(async()=>turn(await snapshot(core,id),second.id).status==='succeeded','next result');
  assert.equal((await chat(core,id)).queueRecovery,undefined);
});

test('Ask interruption waits for confirmed worker exit and dispatches the next message without replaying the interrupted one',async t=>{
  const f=await fixture(t,{holdFirstClose:true}),core=f.open();
  const {id}=await createChat(core,f.project,'ask');
  const command=send(id,'lost Ask message');
  const first=await core.handle(command) as Turn;
  const second=await core.handle(send(id,'queued Ask message')) as Turn;
  await until(()=>f.prompts.length===1,'Ask dispatch');
  f.prompts[0].delta('Visible partial answer');
  f.prompts[0].result.reject(new PiWorkerUnresponsiveError());
  await until(()=>f.closes.length===1,'retirement of unresponsive worker');
  assert.equal(turn(await snapshot(core,id),second.id).status,'queued');
  assert.equal(f.prompts.length,1);
  f.closing.resolve();
  await until(()=>f.prompts.length===2,'automatic Ask recovery');
  const state=await snapshot(core,id);
  assert.equal(turn(state,first.id).status,'interrupted');
  assert.equal(turn(state,first.id).text,'Visible partial answer');
  assert.equal(turn(state,second.id).status,'running');
  assert.equal((await chat(core,id)).queueRecovery,undefined);
  assert.deepEqual(f.prompts.map(item=>[item.worker,item.message]),[[1,'lost Ask message'],[2,'queued Ask message']]);
  assert.equal((await core.handle(command) as Turn).id,first.id);
  assert.equal((await core.handle(command) as Turn).status,'interrupted');
  assert.equal(f.prompts.length,2);
});

test('Ask resumes FIFO only after a late confirmed worker exit and successful resource retirement',async t=>{
  const f=await fixture(t,{lateFirstExit:true}),core=f.open();
  const {id}=await createChat(core,f.project,'ask');
  const original=send(id,'Ask before late worker exit');
  const first=await core.handle(original) as Turn;
  const second=await core.handle(send(id,'first waiting Ask')) as Turn;
  const third=await core.handle(send(id,'second waiting Ask')) as Turn;
  await until(()=>f.prompts.length===1,'first dispatch');
  f.prompts[0].delta('Partial Ask answer');
  f.prompts[0].result.reject(new PiWorkerUnresponsiveError());
  await until(async()=>{
    const current=await chat(core,id);
    return current.runtimeBlocked===true && current.queueRecovery?.worker==='pending' && current.queueRecovery.turnIds.includes(first.id);
  },'failed first close and pending worker exit');
  assert.deepEqual(f.closes,[1]);
  assert.deepEqual((await snapshot(core,id)).turns.map(item=>item.status),['interrupted','queued','queued']);
  assert.equal(f.prompts.length,1);

  // The fake worker reports its own lifecycle; the fixture never signals process.pid.
  f.reportFirstExit();
  await until(()=>f.closes.length===2,'second retirement attempt after exit callback');
  assert.equal((await chat(core,id)).runtimeBlocked,true);
  assert.equal((await chat(core,id)).queueRecovery?.worker,'stopped');
  assert.deepEqual((await snapshot(core,id)).turns.map(item=>item.status),['interrupted','queued','queued']);
  assert.equal(f.prompts.length,1,'closing resources must finish before the next dispatch');

  f.closing.resolve();
  await until(()=>f.prompts.length===2,'first waiting Ask after retirement');
  assert.equal(f.prompts[1].worker,2);
  f.prompts[1].result.resolve({status:'succeeded'});
  await until(()=>f.prompts.length===3,'second waiting Ask after retirement');
  f.prompts[2].result.resolve({status:'succeeded'});
  await until(async()=>turn(await snapshot(core,id),third.id).status==='succeeded','last queued Ask completion');
  const state=await snapshot(core,id);
  assert.deepEqual([first,second,third].map(item=>turn(state,item.id).status),['interrupted','succeeded','succeeded']);
  assert.equal(turn(state,first.id).text,'Partial Ask answer');
  assert.equal((await chat(core,id)).runtimeBlocked,undefined);
  assert.equal((await chat(core,id)).queueRecovery,undefined);
  assert.equal((await core.handle(original) as Turn).id,first.id);
  assert.deepEqual(f.prompts.map(item=>item.message),['Ask before late worker exit','first waiting Ask','second waiting Ask']);
});

test('Ask interrupted by closing Core continues the saved queue after a restart with documented worker exit',async t=>{
  const f=await fixture(t),core=f.open();
  const {id}=await createChat(core,f.project,'ask');
  const original=send(id,'Ask before restart');
  const first=await core.handle(original) as Turn;
  const next=await core.handle(send(id,'Ask after restart')) as Turn;
  await until(()=>f.prompts.length===1,'first Ask dispatch');
  f.prompts[0].delta('Partial Ask answer before restart');
  await core.close();
  const reopened=f.open();
  await until(()=>f.prompts.length===2,'dispatch after restart recovery');
  const state=await snapshot(reopened,id);
  assert.equal(turn(state,first.id).status,'interrupted');
  assert.equal(turn(state,first.id).text,'Partial Ask answer before restart');
  assert.equal(turn(state,next.id).status,'running');
  assert.equal((await chat(reopened,id)).queueRecovery,undefined);
  assert.equal((await reopened.handle(original) as Turn).status,'interrupted');
  assert.deepEqual(f.prompts.map(item=>item.message),['Ask before restart','Ask after restart']);
});

test('Work recovery survives restart, rejects a stale or foreign review, preserves manual pause and queue order',async t=>{
  const f=await fixture(t),core=f.open();
  const {id,projectId}=await createChat(core,f.project,'work');
  const other=await core.handle({type:'conversation.create',projectId}) as Conversation;
  const original=send(id,'partial Work message');
  const first=await core.handle(original) as Turn;
  const second=await core.handle(send(id,'second')) as Turn;
  const third=await core.handle(send(id,'third')) as Turn;
  await until(()=>f.prompts.length===1,'Work dispatch');
  await core.handle({type:'chat.queue',conversationId:id,action:'pause'});
  await core.handle({type:'chat.queue',conversationId:id,action:'move',turnId:third.id,targetId:second.id});
  f.prompts[0].delta('Partial Work output');
  f.prompts[0].result.reject(new PiWorkerUnresponsiveError());
  await until(async()=>(await chat(core,id)).queueRecovery?.worker==='stopped','Work recovery state');
  const before=await chat(core,id);
  assert.deepEqual(before.queueRecovery,{turnIds:[first.id],worker:'stopped'});
  assert.equal(f.prompts.length,1);
  await core.close();

  const reopened=f.open();
  const waiting=await chat(reopened,id);
  assert.deepEqual(waiting.queueRecovery,before.queueRecovery);
  const command=recover(waiting);
  await assert.rejects(reopened.handle({...command,version:command.version+1}));
  await assert.rejects(reopened.handle({...command,turnIds:[third.id]}));
  await assert.rejects(reopened.handle({...command,conversationId:other.id}));
  assert.equal((await chat(reopened,id)).queueRecovery?.worker,'stopped');
  assert.equal(f.prompts.length,1);

  const resolved=await reopened.handle(command) as Conversation;
  assert.equal(resolved.queueRecovery,undefined);
  assert.ok((resolved.queueRecoveryVersion??0)>command.version);
  assert.equal((await reopened.handle(command) as Conversation).queueRecovery,undefined);
  const reviewed=await snapshot(reopened,id);
  assert.equal(turn(reviewed,first.id).status,'interrupted');
  assert.equal(turn(reviewed,first.id).text,'Partial Work output');
  assert.equal((await reopened.handle(original) as Turn).id,first.id);
  const pending=[turn(reviewed,second.id),turn(reviewed,third.id)];
  assert.ok(pending.every(item=>item.status==='queued'&&item.queue?.paused));
  assert.ok(pending[1].queue!.position<pending[0].queue!.position);
  assert.equal(f.prompts.length,1);
  await reopened.close();

  const resumed=f.open();
  assert.equal((await chat(resumed,id)).queueRecovery,undefined);
  assert.equal((await resumed.handle(command) as Conversation).queueRecovery,undefined);
  assert.equal(f.prompts.length,1,'confirmed recovery must retain the manual pause through another restart');
  await resumed.handle({type:'chat.queue',conversationId:id,action:'resume'});
  await until(()=>f.prompts.length===2,'dispatch of reordered third message');
  assert.equal(f.prompts[1].message,'third');
  f.prompts[1].result.resolve({status:'succeeded'});
  await until(()=>f.prompts.length===3,'dispatch of second message');
  assert.equal(f.prompts[2].message,'second');
  f.prompts[2].result.resolve({status:'succeeded'});
  await until(async()=>turn(await snapshot(resumed,id),second.id).status==='succeeded','all reviewed work completed');
  assert.deepEqual(f.prompts.map(item=>item.message),['partial Work message','third','second']);
});

test('unknown Work tool outcome requires review even when the SDK confirms a terminal result',async t=>{
  const f=await fixture(t),core=f.open();
  const {id}=await createChat(core,f.project,'work');
  const first=await core.handle(send(id,'Work with uncertain tool effect')) as Turn;
  const queued=await core.handle(send(id,'later Work message')) as Turn;
  await until(()=>f.prompts.length===1,'Work dispatch');
  const prompt=f.prompts[0];
  assert.ok(prompt.activity);
  const tool={kind:'tool' as const,id:'write-fixture',name:'write'};
  prompt.activity({...tool,status:'running'});
  prompt.activity({...tool,status:'unknown',failure:'not_confirmed'});
  prompt.delta('Tool returned no confirmed outcome');
  prompt.result.resolve({status:'succeeded'});
  await until(async()=>(await chat(core,id)).queueRecovery?.worker==='stopped','review after uncertain tool outcome');
  const state=await snapshot(core,id);
  assert.equal(turn(state,first.id).status,'interrupted');
  assert.equal(turn(state,first.id).activity?.tools.find(item=>item.id===tool.id)?.status,'unknown');
  assert.equal(turn(state,queued.id).status,'queued');
  assert.equal(f.prompts.length,1);
  await core.handle(recover(await chat(core,id)));
  await until(()=>f.prompts.length===2,'next message after review');
  assert.equal(f.prompts[1].message,'later Work message');
  assert.notEqual(f.prompts[1].worker,f.prompts[0].worker,'reviewed interruption releases the old worker');
});

test('an unconfirmed previous worker PID stays pending across restart and cannot be bypassed by a recovery request',async t=>{
  const f=await fixture(t,{unconfirmedFirstExit:true}),core=f.open();
  const {id}=await createChat(core,f.project,'work');
  const first=await core.handle(send(id,'Work with surviving owner')) as Turn;
  const later=await core.handle(send(id,'waiting for exit')) as Turn;
  await until(()=>f.prompts.length===1,'dispatch with recorded worker owner');
  f.prompts[0].result.reject(new PiWorkerUnresponsiveError());
  await until(async()=>(await chat(core,id)).queueRecovery?.worker==='pending','interruption with unconfirmed exit');
  await core.close();

  const reopened=f.open();
  const current=await chat(reopened,id);
  assert.deepEqual(current.queueRecovery,{turnIds:[first.id],worker:'pending'});
  assert.doesNotThrow(()=>process.kill(process.pid,0));
  const command=recover(current);
  await assert.rejects(reopened.handle(command));
  await assert.rejects(reopened.handle({...command,confirmWorkerStopped:true}));
  const state=await snapshot(reopened,id);
  assert.equal(turn(state,first.id).status,'interrupted');
  assert.equal(turn(state,later.id).status,'queued');
  assert.equal((await chat(reopened,id)).queueRecovery?.worker,'pending');
  assert.equal(f.prompts.length,1);
});

test('legacy abandoned chat without worker identity needs explicit confirmation of the previous process stopping',async t=>{
  const f=await fixture(t);
  await mkdir(f.profile);
  const store=new Store(join(f.profile,'state.sqlite'));
  let legacy: Conversation, first: Turn, queued: Turn;
  try {
    const project=store.project(f.project,'Legacy fixture');
    legacy=store.newConversation(project.id,undefined,'work');
    first=store.enqueue(legacy.id,randomUUID(),'legacy active Work',[]).turn;
    store.state(first.id,'running');
    store.intent(first.id);
    queued=store.enqueue(legacy.id,randomUUID(),'legacy pending Work',[]).turn;
  } finally {
    store.close();
  }

  const core=f.open();
  const current=await chat(core,legacy.id);
  assert.deepEqual(current.queueRecovery,{turnIds:[first.id],worker:'unverified'});
  const command=recover(current);
  await assert.rejects(core.handle(command));
  assert.equal(f.prompts.length,0);
  const resolved=await core.handle({...command,confirmWorkerStopped:true}) as Conversation;
  assert.equal(resolved.queueRecovery,undefined);
  await until(()=>f.prompts.length===1,'legacy queued dispatch after explicit confirmation');
  const state=await snapshot(core,legacy.id);
  assert.equal(turn(state,first.id).status,'interrupted');
  assert.equal(turn(state,queued.id).status,'running');
  assert.equal(f.prompts[0].message,'legacy pending Work');
});
