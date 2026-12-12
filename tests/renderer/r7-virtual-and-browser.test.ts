import {test} from 'node:test'
import assert from 'node:assert/strict'
import {offsets,anchoredOffset,virtualRange} from '../../apps/desktop/renderer/ui/virtual-range'
import {BrowserOwnerBoot} from '../../apps/desktop/main/browser-owner-boot'
import {safeInputUsage,safeToolInput,safeToolOutput} from '../../packages/contracts/activity-display'

test('measured virtualization is bounded and preserves the same visible row when earlier pages or heights change',()=>{
  const keys=Array.from({length:1000},(_,i)=>'turn-'+i)
  const old=offsets(keys,new Map()),top=old[420]+51
  const range=virtualRange(old,top,660)
  assert.ok(range.start<420&&range.end>420&&range.end-range.start<24)
  const earlier=['pre1','pre2',...keys]
  const next=offsets(earlier,new Map([['pre1',110],['pre2',112]]))
  assert.equal(anchoredOffset(keys,old,earlier,next,top),next[422]+51)
  assert.equal(virtualRange(offsets(keys.slice(0,12),new Map()),0,660).end,12)
});

const a={projectId:'one',conversationId:'first'},b={projectId:'one',conversationId:'second'},outside={projectId:'two',conversationId:'first'}
test('owner browser first reveal waits for the real layout, then refuses background or repeated hidden access',async()=>{
  const boot=new BrowserOwnerBoot(200),signal=new AbortController().signal
  boot.select(a);let ready=false,calls=0
  const reveal=()=>{++calls;ready=true}
  await assert.rejects(boot.show(b,signal,()=>true,reveal))
  await assert.rejects(boot.show(outside,signal,()=>true,reveal))
  assert.equal(calls,0);
  await boot.show(a,signal,()=>ready,reveal)
  assert.equal(calls,1)
  ready=false
  await assert.rejects(boot.show(a,signal,()=>ready,reveal))
  assert.equal(calls,1)
})

test('an observation cannot inherit an in-flight reveal on owner switch or after abort',async()=>{
  const boot=new BrowserOwnerBoot(250)
  const controller=new AbortController()
  boot.select(a)
  const first=boot.show(a,controller.signal,()=>false,()=>boot.select(b))
  await assert.rejects(first)
  const second=boot.show(b,controller.signal,()=>false,()=>controller.abort())
  await assert.rejects(second)
  await assert.rejects(boot.show(b,controller.signal,()=>true,()=>assert.fail('unexpected reveal')))
})

test('activity audit never serializes unknown keys, text, overflows, or misreported part counts',()=>{
  assert.deepEqual(safeToolInput({fields:2,Authorization:'PRIVATE_CREDENTIAL'}),{fields:2})
  assert.deepEqual(safeToolOutput({parts:2,textParts:1,imageParts:1,dom:'PRIVATE'}),{parts:2,textParts:1,imageParts:1})
  assert.equal(safeToolOutput({parts:1,textParts:2,imageParts:1}),undefined)
  assert.equal(safeToolInput({fields:99999}),undefined)
  assert.equal(safeInputUsage({modelId:'fake private',tokens:784}),undefined)
})
