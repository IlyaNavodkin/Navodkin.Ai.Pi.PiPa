import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigurationGate } from '../../packages/pi-worker/src/configuration.js';
import type { WorkerState } from '../../packages/pi-adapter/src/worker-protocol.js';

const initial = (): WorkerState => ({tools: ['read','write'], isStreaming:false, isCompacting:false, sessionId:'test', pendingMessageCount:0, thinkingLevel:'low'});

test('partial setter failure reports the caller revision and permanently retires the worker', async () => {
  let state=initial();const gate=new ConfigurationGate();const desired={thinkingLevel:'high',activeTools:['read']};
  const result=await gate.apply(7,desired,()=>state,()=>true,async()=>{
    state={...state,thinkingLevel:'high'};throw Error('fixture setter failed after a change');
  });
  assert.equal(result.revision,7);assert.equal(result.outcome,'partial');assert.equal(result.reason,'residual_capability');
  assert.deepEqual(result.residualTools,['write']);assert.deepEqual(result.deniedTools,[]);assert.ok(gate.blocked);
  let reconfigured=false;
  const retry=await gate.apply(8,desired,()=>state,()=>true,async()=>{reconfigured=true;state={...state,tools:['read']};});
  assert.equal(retry.outcome,'partial');assert.equal(retry.reason,'retirement_required');assert.equal(reconfigured,false);
  assert.equal(gate.blocked,true);
});

test('a proved preflight rejection makes no setter call and does not retire the worker',async()=>{
  const gate=new ConfigurationGate();let state=initial(),called=false;
  const invalid=await gate.apply(1,{thinkingLevel:'high'},()=>state,()=>false,async()=>{called=true});
  assert.equal(invalid.outcome,'rejected');assert.equal(invalid.reason,'preflight_rejected');assert.equal(called,false);
  assert.deepEqual(invalid.state,state);assert.equal(gate.blocked,false);
  const valid=await gate.apply(2,{thinkingLevel:'high'},()=>state,()=>true,async()=>{state={...state,thinkingLevel:'high'};});
  assert.equal(valid.outcome,'applied');assert.equal(valid.reason,'confirmed');assert.equal(gate.blocked,false);
});

test('an exception after entering a setter is uncertain even if every observed field appears unchanged',async()=>{
  const gate=new ConfigurationGate(),state=initial();let auxiliaryEffect=false;
  const result=await gate.apply(9,{thinkingLevel:'high'},()=>state,()=>true,async()=>{
    auxiliaryEffect=true;throw Error('A transcript event may already have been written.');
  });
  assert.equal(auxiliaryEffect,true);assert.equal(result.outcome,'partial');assert.equal(result.reason,'setter_uncertain');
  assert.deepEqual(result.state,state);assert.ok(gate.blocked);
});

test('T97 differentiates harmless out-of-ceiling requests, missing allowed tools and live residual tools',async()=>{
  const ceiling=new Set(['read','grep']);let state={...initial(),tools:['read']};const gate=new ConfigurationGate();
  const filtered=await gate.apply(1,{activeTools:['read','write']},()=>state,()=>true,async()=>{},ceiling);
  assert.equal(filtered.outcome,'applied');assert.equal(filtered.reason,'confirmed');
  assert.deepEqual(filtered.requestedTools,['read','write']);assert.deepEqual(filtered.activeTools,['read']);
  assert.deepEqual(filtered.deniedTools,['write']);assert.deepEqual(filtered.missingTools,[]);assert.deepEqual(filtered.residualTools,[]);
  assert.deepEqual(filtered.mismatchedTools,['write']);assert.equal(gate.blocked,false);
  const missing=await gate.apply(2,{activeTools:['read','grep']},()=>state,()=>true,async()=>{},ceiling);
  assert.equal(missing.outcome,'partial');assert.equal(missing.reason,'confirmation_mismatch');assert.deepEqual(missing.missingTools,['grep']);
  assert.deepEqual(missing.deniedTools,[]);assert.deepEqual(missing.residualTools,[]);assert.ok(gate.blocked);
  const second=new ConfigurationGate();
  const excessive=await second.apply(3,{activeTools:['read']},()=>state,()=>true,async()=>{state={...state,tools:['read','write']};},ceiling);
  assert.equal(excessive.outcome,'partial');assert.equal(excessive.reason,'residual_capability');assert.deepEqual(excessive.residualTools,['write']);assert.ok(second.blocked);
});

test('the existing loadout is immutable if tool changes were not requested, even for an in-ceiling grant',async()=>{
  const ceiling=new Set(['read','write']);let state={...initial(),tools:['read']};const gate=new ConfigurationGate();
  // The fake changes a shared array in-place to verify that observations are immutable snapshots.
  const result=await gate.apply(1,{thinkingLevel:'high'},()=>state,()=>true,async()=>{state.tools.push('write');state={...state,thinkingLevel:'high'};},ceiling);
  assert.equal(result.outcome,'partial');assert.equal(result.reason,'residual_capability');
  assert.deepEqual(result.residualTools,['write']);assert.deepEqual(result.mismatchedTools,['write']);assert.ok(gate.blocked);
});

test('an already excessive state and an unobservable state each fail closed with no restoration setter',async()=>{
  const first=new ConfigurationGate();let attempted=false;
  const excessive=await first.apply(1,{activeTools:['read']},initial,()=>true,async()=>{attempted=true;},new Set(['read']));
  assert.equal(excessive.reason,'residual_capability');assert.deepEqual(excessive.residualTools,['write']);assert.equal(attempted,false);assert.ok(first.blocked);
  let reads=0;const second=new ConfigurationGate();
  await assert.rejects(second.apply(1,{activeTools:[]},()=>{if(++reads>1)throw Error('fixture lost state');return initial();},()=>true,async()=>{}),/could not be verified/);
  assert.equal(second.blocked,true);
  const retry=await second.apply(2,{activeTools:['read','write']},initial,()=>true,async()=>{attempted=true;});
  assert.equal(retry.reason,'retirement_required');assert.equal(attempted,false);
});

test('confirmation requires stable transcript identity and accepts an observable concrete default thinking level',async()=>{
  let state=initial();const gate=new ConfigurationGate();
  const applied=await gate.apply(1,{thinkingLevel:'default'},()=>state,()=>true,async()=>{state={...state,thinkingLevel:'off'};});
  assert.equal(applied.outcome,'applied');assert.equal(applied.state.thinkingLevel,'off');
  const moved=await gate.apply(2,{thinkingLevel:'high'},()=>state,()=>true,async()=>{state={...state,thinkingLevel:'high',sessionId:'different'};});
  assert.equal(moved.outcome,'partial');assert.equal(moved.reason,'confirmation_mismatch');assert.ok(gate.blocked);
});
