import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import type { Conversation, Project, Snapshot, Turn } from '../../packages/contracts';
import type { BrowserInputRequest } from '../../packages/contracts/browser';
import type {PiExecutionStatus} from '../../packages/contracts/activity-display';
import { Core } from '../../packages/core/core';
import {PiWorkerUnresponsiveError,type PiCompactResult,type PiInFlightResult,type PiSession,type PiTurnResult} from '../../packages/pi-adapter/src';

const next = () => Promise.withResolvers<PiTurnResult>();

function fixture() {
  const profile = mkdtempSync(join(tmpdir(), 'pi-pa-core-'));
  const prompts: Array<{ message: string; delta: (text: string) => void; result: ReturnType<typeof next>; execution?: (status:PiExecutionStatus)=>void }> = [];
  const supplemental: Array<{ mode: 'steer' | 'follow_up'; message: string; result: ReturnType<typeof Promise.withResolvers<PiInFlightResult>> }> = [];
  const compactions: ReturnType<typeof Promise.withResolvers<PiCompactResult>>[] = [];
  const compactionStatuses: ((status:PiExecutionStatus)=>void|undefined)[]=[];
  let opened = 0;
  const pi: PiSession = {
    prompt(message, delta, _activity, _turnId, _diagnostics, _image, _marks, _start, execution) {
      const result = next();
      prompts.push({ message, delta, result, execution });
      return result.promise;
    },
    async abort() {
      prompts.at(-1)?.result.resolve({ status: 'cancelled' });
    },
    canSendInFlight: () => prompts.length > 0,
    sendInFlight(mode, message) {
      const result = Promise.withResolvers<PiInFlightResult>();
      supplemental.push({ mode, message, result });
      return result.promise;
    },
    compact(execution) {
      const result = Promise.withResolvers<PiCompactResult>();
      compactions.push(result);
      compactionStatuses.push(status=>execution?.(status));
      return result.promise;
    },
    async close() {
      for (const prompt of prompts) prompt.result.reject(new Error('Pi disconnected'));
      for (const input of supplemental) input.result.resolve('unknown');
      for (const compact of compactions) compact.resolve('unknown');
    },
  };
  const open = () => new Core(profile, async () => { opened++; return pi; }, () => undefined);
  return { profile, prompts, supplemental, compactions, compactionStatuses, open, opened: () => opened, dispose: () => rmSync(profile, { recursive: true, force: true }) };
}

async function createChat(core: Core, root: string): Promise<Conversation> {
  const { id } = await core.handle({ type: 'project.create', root }) as Project;
  return await core.handle({ type: 'conversation.create', projectId: id }) as Conversation;
}

test('persists output, deduplicates sends and dispatches the next queued message', async () => {
  const fixtureState = fixture();
  const core = fixtureState.open();
  try {
    const { id } = await createChat(core, fixtureState.profile);
    const command = { type: 'turn.send', conversationId: id, requestId: 'request-1', message: 'one' } as const;
    const first = await core.handle(command) as Turn;
    const duplicate = await core.handle(command) as Turn;
    assert.equal(first.id, duplicate.id);
    await assert.rejects(core.handle({ ...command, message: 'changed' }), /requestId/);
    const second = await core.handle({ ...command, requestId: 'request-2', message: 'two' }) as Turn;
    assert.equal(second.status, 'queued');
    await setImmediate();
    assert.deepEqual(fixtureState.prompts.map(prompt => prompt.message), ['one']);
    const now=Date.now();
    const execution:PiExecutionStatus={phase:'model',phaseStartedAt:now,lastProgressAt:now,slow:true};
    assert.ok(fixtureState.prompts[0].execution);
    fixtureState.prompts[0].execution(execution);
    assert.deepEqual(((await core.handle({type:'snapshot',conversationId:id})) as Snapshot).turns[0].activity?.execution,execution);
    fixtureState.prompts[0].delta('first ');
    fixtureState.prompts[0].delta('answer');
    fixtureState.prompts[0].result.resolve({ status: 'succeeded' });
    await setImmediate();
    assert.deepEqual(fixtureState.prompts.map(prompt => prompt.message), ['one', 'two']);
    const snapshot = await core.handle({ type: 'snapshot', conversationId: id }) as Snapshot;
    assert.equal(snapshot.turns[0].text, 'first answer');
    assert.equal(snapshot.turns[0].status, 'succeeded');
    assert.equal(snapshot.turns[0].activity?.execution,undefined);
  } finally {
    await core.close();
    fixtureState.dispose();
  }
});

test('restores partial output after restart and never repeats an uncertain request', async () => {
  const fixtureState = fixture();
  const core = fixtureState.open();
  let reopened: Core | undefined;
  try {
    const { id } = await createChat(core, fixtureState.profile);
    const command = { type: 'turn.send', conversationId: id, requestId: 'lost', message: 'one' } as const;
    const turn = await core.handle(command) as Turn;
    const queued = await core.handle({ ...command, requestId: 'queued', message: 'two' }) as Turn;
    await setImmediate();
    fixtureState.prompts[0].delta('partial');
    await core.close();
    reopened = fixtureState.open();
    const snapshot = await reopened.handle({ type: 'snapshot' }) as Snapshot;
    assert.equal(snapshot.turns[0].id, turn.id);
    assert.equal(snapshot.turns[0].text, 'partial');
    assert.equal(snapshot.turns[0].status, 'interrupted');
    assert.equal(snapshot.turns[1].status, 'queued');
    assert.equal((await reopened.handle(command) as Turn).status, 'interrupted');
    await assert.rejects(reopened.handle({ ...command, requestId: 'new' }), /исход .* неизвестен/i);
    const cancelled = await reopened.handle({ type: 'turn.abort', conversationId: id, turnId: queued.id }) as Turn;
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(fixtureState.prompts.length, 1);
  } finally {
    await reopened?.close();
    await core.close();
    fixtureState.dispose();
  }
});

test('a failed worker health check preserves partial output and blocks blind queue replay',async()=>{
  const f=fixture(),core=f.open();
  try{
    const {id}=await createChat(core,f.profile);
    const command={type:'turn.send',conversationId:id,requestId:'health',message:'one'} as const;
    const first=await core.handle(command) as Turn;
    const queued=await core.handle({...command,requestId:'pending',message:'two'}) as Turn;
    await setImmediate();
    f.prompts[0].delta('partial before lost worker');
    f.prompts[0].result.reject(new PiWorkerUnresponsiveError());
    await setImmediate();await setImmediate();
    const state=await core.handle({type:'snapshot',conversationId:id}) as Snapshot;
    const interrupted=state.turns.find(turn=>turn.id===first.id)!;
    assert.equal(interrupted.status,'interrupted');
    assert.match(interrupted.error??'',/Pi перестал отвечать/);
    assert.equal(interrupted.text,'partial before lost worker');
    assert.equal(state.turns.find(turn=>turn.id===queued.id)?.status,'queued');
    assert.equal(f.prompts.length,1);
  }finally{await core.close();f.dispose();}
});

test('waits for Pi to confirm cancellation', async () => {
  const fixtureState = fixture();
  const core = fixtureState.open();
  try {
    const { id } = await createChat(core, fixtureState.profile);
    const first = await core.handle({ type: 'turn.send', conversationId: id, requestId: 'stop', message: 'stop me' }) as Turn;
    const second = await core.handle({ type: 'turn.send', conversationId: id, requestId: 'next', message: 'next' }) as Turn;
    await setImmediate();
    assert.equal(fixtureState.prompts[0]?.message, 'stop me');
    const abort = { type: 'turn.abort', conversationId: id, turnId: first.id } as const;
    const pending = await core.handle(abort) as Turn;
    assert.equal(pending.status, 'cancelling');
    await setImmediate();
    const snapshot = await core.handle({ type: 'snapshot', conversationId: id }) as Snapshot;
    assert.equal(snapshot.turns[0].status, 'cancelled');
    assert.equal(snapshot.turns[1].id, second.id);
    assert.equal(snapshot.turns[1].status, 'running');
    assert.equal((await core.handle(abort) as Turn).status, 'cancelled');
    assert.equal((await core.handle({ type: 'snapshot', conversationId: id }) as Snapshot).turns[1].status, 'running');
  } finally {
    await core.close();
    fixtureState.dispose();
  }
});

test('removes a waiting turn without aborting Pi, even when cancellation races with dispatch', async () => {
  const fixtureState = fixture();
  const core = fixtureState.open();
  try {
    const { id } = await createChat(core, fixtureState.profile);
    const send = async (message: string) => await core.handle({
      type: 'turn.send', conversationId: id, requestId: message, message,
    }) as Turn;
    const remove = async (turn: Turn) => await core.handle({
      type: 'turn.abort', conversationId: id, turnId: turn.id, onlyQueued: true,
    }) as Turn;
    const first = await send('first');
    const removed = await send('removed');
    const nextTurn = await send('next');
    assert.equal((await remove(removed)).status, 'cancelled');
    assert.equal((await remove(removed)).status, 'cancelled');
    assert.equal((await remove(first)).status, 'running');
    await setImmediate();
    assert.deepEqual(fixtureState.prompts.map(prompt => prompt.message), ['first']);
    fixtureState.prompts[0].result.resolve({ status: 'succeeded' });
    await setImmediate();
    assert.deepEqual(fixtureState.prompts.map(prompt => prompt.message), ['first', 'next']);
    assert.equal((await remove(nextTurn)).status, 'running');
    await setImmediate();
    const snapshot = await core.handle({ type: 'snapshot', conversationId: id }) as Snapshot;
    assert.deepEqual(snapshot.turns.map(turn => turn.status), ['succeeded', 'cancelled', 'running']);
  } finally {
    await core.close();
    fixtureState.dispose();
  }
});

test('associates explicit steering and follow-up with their active turn and deduplicates replay', async () => {
  const fixtureState = fixture();
  const core = fixtureState.open();
  try {
    const { id, projectId } = await createChat(core, fixtureState.profile);
    const base = { type: 'turn.send', conversationId: id } as const;
    const first = await core.handle({ ...base, requestId: 'original', message: 'same user text' }) as Turn;
    await setImmediate();
    const steer = { ...base, requestId: 'steer', message: 'same user text', inputMode: 'steer', targetTurnId: first.id } as const;
    const row = await core.handle(steer) as Turn;
    assert.equal(row.status, 'queued');
    assert.equal(row.targetTurnId, first.id);
    assert.equal(row.inputMode, 'steer');
    assert.equal((await core.handle(steer) as Turn).id, row.id);
    await assert.rejects(core.handle({ ...steer, inputMode: 'follow_up' }), /requestId/);
    await assert.rejects(core.handle({ ...steer, requestId: 'pending', inputMode: 'follow_up' }), /текущий ход/i);
    await assert.rejects(core.handle({ ...steer, requestId: 'wrong', targetTurnId: row.id }), /текущий ход/i);
    assert.equal((await core.handle({ type: 'turn.abort', conversationId: id, turnId: row.id, onlyQueued: true }) as Turn).status, 'queued');
    assert.deepEqual(fixtureState.supplemental.map(({ mode, message }) => [mode, message]), [['steer', 'same user text']]);
    fixtureState.supplemental[0].result.resolve('delivered');
    await setImmediate();
    assert.equal((await core.handle(steer) as Turn).status, 'succeeded');

    const followup = { ...steer, requestId: 'follow', message: 'then also this', inputMode: 'follow_up' } as const;
    await core.handle(followup);
    await core.handle({ ...base, requestId: 'normal', message: 'independent' });
    fixtureState.prompts[0].result.resolve({ status: 'succeeded' });
    await setImmediate();
    assert.equal(fixtureState.prompts.length, 1);
    const lateAction: BrowserInputRequest = {
      type: 'input', projectId, conversationId: id, actionId: randomUUID(), operation: { kind: 'click' },
      target: { tabId: randomUUID(), documentId: randomUUID(), snapshotId: randomUUID(), ref: 'e1' },
    };
    assert.throws(() => core.beginBrowserInput(first.id, lateAction), /уже недоступен/i);
    assert.equal(core.authorizeBrowserInput(lateAction, first.id), false);
    fixtureState.supplemental[1].result.resolve('delivered');
    await setImmediate();
    assert.deepEqual(fixtureState.prompts.map(prompt => prompt.message), ['same user text', 'independent']);
    assert.equal((await core.handle(followup) as Turn).status, 'succeeded');
    assert.equal(fixtureState.opened(), 1);
  } finally {
    await core.close();
    fixtureState.dispose();
  }
});

test('retires the Pi process at settlement when an accepted supplemental message was never delivered', async () => {
  const fixtureState = fixture();
  const core = fixtureState.open();
  try {
    const { id } = await createChat(core, fixtureState.profile);
    const base = { type: 'turn.send', conversationId: id } as const;
    const first = await core.handle({ ...base, requestId: 'a', message: 'primary' }) as Turn;
    await setImmediate();
    const request = { ...base, requestId: 'input', message: 'late follow-up', inputMode: 'follow_up', targetTurnId: first.id } as const;
    await core.handle(request);
    await core.handle({ ...base, requestId: 'b', message: 'regular next' });
    fixtureState.supplemental[0].result.resolve('not_delivered');
    fixtureState.prompts[0].result.resolve({ status: 'cancelled' });
    await setImmediate();
    assert.equal((await core.handle(request) as Turn).status, 'cancelled');
    assert.deepEqual(fixtureState.prompts.map(prompt => prompt.message), ['primary', 'regular next']);
    assert.equal(fixtureState.opened(), 2);
  } finally {
    await core.close();
    fixtureState.dispose();
  }
});

test('recovers unfinished supplemental delivery without replaying it or starting the ordinary queue', async () => {
  const fixtureState = fixture();
  const core = fixtureState.open();
  let reopened: Core | undefined;
  try {
    const { id } = await createChat(core, fixtureState.profile);
    const base = { type: 'turn.send', conversationId: id } as const;
    const first = await core.handle({ ...base, requestId: 'a', message: 'primary' }) as Turn;
    await setImmediate();
    const request = { ...base, requestId: 'input', message: 'possibly delivered', inputMode: 'steer', targetTurnId: first.id } as const;
    await core.handle(request);
    await core.handle({ ...base, requestId: 'b', message: 'ordinary' });
    assert.equal(fixtureState.supplemental.length, 1);
    await core.close();

    reopened = fixtureState.open();
    assert.equal((await reopened.handle(request) as Turn).status, 'interrupted');
    const state = await reopened.handle({ type: 'snapshot', conversationId: id }) as Snapshot;
    assert.deepEqual(state.turns.map(turn => turn.status), ['interrupted', 'interrupted', 'queued']);
    assert.equal(fixtureState.supplemental.length, 1);
    assert.equal(fixtureState.prompts.length, 1);
  } finally {
    await reopened?.close();
    await core.close();
    fixtureState.dispose();
  }
});

test('compaction runs one explicit idle operation and checkpoints its result before releasing the prompt queue', async () => {
  const f = fixture();
  const core = f.open();
  try {
    const { id } = await createChat(core, f.profile);
    const command = { type: 'conversation.compact', conversationId: id, requestId: 'compact' } as const;
    const send = { type: 'turn.send', conversationId: id, requestId: 'initial', message: 'one' } as const;
    await assert.rejects(core.handle(command), /первого/i);
    await core.handle(send);
    await assert.rejects(core.handle(command), /активного/i);
    await setImmediate();
    f.prompts[0].result.resolve({ status: 'succeeded' });
    await setImmediate();
    const operation = await core.handle(command) as Turn;
    assert.equal(operation.operation, 'compact');
    assert.equal((await core.handle(command) as Turn).id, operation.id);
    assert.equal(f.compactions.length, 1);
    const now=Date.now();
    const execution:PiExecutionStatus={phase:'compacting',phaseStartedAt:now,lastProgressAt:now,slow:true};
    f.compactionStatuses[0](execution);
    const running=await core.handle({type:'snapshot',conversationId:id}) as Snapshot;
    assert.deepEqual(running.turns.find(turn=>turn.id===operation.id)?.activity?.execution,execution);
    await assert.rejects(core.handle({ ...command, requestId: 'second-compact' }), /активного/i);
    await core.handle({ ...send, requestId: 'queued', message: 'two' });
    assert.deepEqual(f.prompts.map(item => item.message), ['one']);
    f.compactions[0].resolve('succeeded');
    await setImmediate();
    assert.equal((await core.handle(command) as Turn).status, 'succeeded');
    assert.deepEqual(f.prompts.map(item => item.message), ['one', 'two']);
    assert.equal(f.opened(), 1);
  } finally {
    await core.close();
    f.dispose();
  }
});

test('a lost compaction result remains interrupted after restart and blocks automatic replay', async () => {
  const f = fixture();
  const core = f.open();
  let reopened: Core | undefined;
  try {
    const { id } = await createChat(core, f.profile);
    const command = { type: 'conversation.compact', conversationId: id, requestId: 'compact' } as const;
    const send = { type: 'turn.send', conversationId: id, requestId: 'initial', message: 'one' } as const;
    await core.handle(send);
    await setImmediate();
    f.prompts[0].result.resolve({ status: 'succeeded' });
    await setImmediate();
    await core.handle(command);
    await core.handle({ ...send, requestId: 'waiting' });
    await core.close();
    reopened = f.open();
    assert.equal((await reopened.handle(command) as Turn).status, 'interrupted');
    assert.equal(f.compactions.length, 1);
    assert.equal(f.prompts.length, 1);
    assert.deepEqual(((await reopened.handle({ type: 'snapshot' })) as Snapshot).turns.map(turn => turn.status), ['succeeded', 'interrupted', 'queued']);
  } finally {
    await reopened?.close();
    await core.close();
    f.dispose();
  }
});

test('manual context compaction can be stopped through the ordinary abort path',async()=>{
  const f=fixture(),core=f.open();
  try{
    const {id}=await createChat(core,f.profile);
    await core.handle({type:'turn.send',conversationId:id,requestId:'seed',message:'seed'});
    await setImmediate();f.prompts[0].result.resolve({status:'succeeded'});await setImmediate();
    const operation=await core.handle({type:'conversation.compact',conversationId:id,requestId:'compact'}) as Turn;
    assert.equal((await core.handle({type:'turn.abort',conversationId:id,turnId:operation.id}) as Turn).status,'cancelling');
    f.compactions[0].resolve('cancelled');await setImmediate();
    const state=await core.handle({type:'snapshot',conversationId:id}) as Snapshot;
    assert.equal(state.turns.find(turn=>turn.id===operation.id)?.status,'cancelled');
  }finally{await core.close();f.dispose();}
});
