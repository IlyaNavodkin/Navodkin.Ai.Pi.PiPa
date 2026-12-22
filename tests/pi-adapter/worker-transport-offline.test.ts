import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixtureWorker, workerDirectory } from '../fixtures/worker-test-path.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { PiWorkerSession, type WorkerSessionOptions } from '../../packages/pi-adapter/src/worker-session.js';
import { promptFailure, promptFailureMessage } from '../../packages/pi-adapter/src/prompt-failure.js';
import {PiWorkerUnresponsiveError} from '../../packages/pi-adapter/src/session.js';
import type {PiExecutionStatus} from '../../packages/contracts/activity-display.js';

test('provider failures have actionable categories without raw error content',()=>{
  for (const [raw,code] of [['401 invalid_api_key','authentication'],['403 Forbidden','permission'],
    ['429 rate limit','rate_limit'],['429 insufficient_quota','quota'],['context_length_exceeded','context'],['Request timed out','timeout'],
    ['ENOTFOUND','network'],['other','provider']]){
    const category=promptFailure(new Error(raw+' synthetic-secret'));
    assert.equal(category,code);
    assert.doesNotMatch(promptFailureMessage(category),/synthetic-secret/);
  }
  assert.doesNotMatch(promptFailureMessage('unknown synthetic-secret'),/synthetic-secret/);
});

async function open(t: TestContext, customize: Partial<WorkerSessionOptions>={}) {
  const {root,cwd,agentDir,sessionDir,cleanup}=await workerDirectory();
  const opts:WorkerSessionOptions={cwd,agentDir,sessionDir,workerPath:fixtureWorker,version:1,tools:['read'],extensionPaths:[],skills:[],instructions:'',...customize};
  try {
    const opened=await PiWorkerSession.open(opts);t.after(async()=>{try{await opened.session.close();}finally{await cleanup();}});
    return {...opened,root,cwd,agentDir,sessionDir};
  } catch(error) {await cleanup();throw error;}
}
type PromptUI = Parameters<NonNullable<WorkerSessionOptions['onUiRequest']>>[0];
async function until(predicate:()=>boolean) {const end=Date.now()+2500;while(!predicate()){assert.ok(Date.now()<end,'timed out waiting for fixture');await sleep(5);}}

const quickWatchdog={intervalMs:150,timeoutMs:100,missedProbes:3,idleWarningMs:250};
test('one missed probe and a quiet responsive worker only warn; fresh progress restores normal state', {timeout:12000}, async t=>{
  const {session}=await open(t,{watchdogTiming:quickWatchdog});
  const statuses:PiExecutionStatus[]=[],text:string[]=[];
  const result=await session.prompt('responsive-stall',delta=>text.push(delta),undefined,undefined,undefined,undefined,undefined,undefined,
    state=>statuses.push(state));
  assert.deepEqual(result,{status:'succeeded'});
  assert.deepEqual(text,['recovered']);
  assert.ok(statuses.some(state=>state.checking),'the isolated probe timeout should be visible');
  assert.ok(statuses.some(state=>state.slow&&!state.checking),'responsive worker with no progress should warn');
  assert.equal(statuses.at(-1)?.phase,'writing');
  assert.equal(statuses.at(-1)?.slow,undefined);
  assert.equal(statuses.at(-1)?.checking,undefined);
  assert.deepEqual(await session.prompt('next',()=>{}),{status:'succeeded'});
});

test('an actually blocked worker fails after consecutive health probes and retains partial output', {timeout:15000}, async t=>{
  const {session}=await open(t,{watchdogTiming:quickWatchdog});
  const text:string[]=[],statuses:PiExecutionStatus[]=[];
  await assert.rejects(session.prompt('freeze-worker',delta=>text.push(delta),undefined,undefined,undefined,undefined,undefined,undefined,
    state=>statuses.push(state)),PiWorkerUnresponsiveError);
  assert.deepEqual(text,['partial before freeze']);
  assert.ok(statuses.some(state=>state.checking));
  await assert.rejects(session.prompt('no replay',()=>{}),PiWorkerUnresponsiveError);
});

test('waiting for an operator remains a healthy operation without a no-progress warning', {timeout:12000}, async t=>{
  const questions:Parameters<NonNullable<WorkerSessionOptions['onHumanQuestion']>>[0][]=[],statuses:PiExecutionStatus[]=[];
  const {session}=await open(t,{tools:['ask_human'],watchdogTiming:quickWatchdog,onHumanQuestion:question=>questions.push(question)});
  const running=session.prompt('operator-answer',()=>{},undefined,undefined,undefined,undefined,undefined,undefined,state=>statuses.push(state));
  void running.catch(()=>{});
  await until(()=>questions.length===1&&statuses.some(state=>state.phase==='waiting_user'));
  await sleep(600);
  assert.ok(statuses.every(state=>!state.slow));
  assert.equal(questions[0].respond({kind:'answer',text:'yes'}),true);
  assert.deepEqual(await running,{status:'succeeded'});
});

test('real JSONL client correlates out-of-order replies and streams through one process across live model/config changes', {timeout:12000}, async t=>{
  const {session,state,cwd,capabilities}=await open(t);assert.equal(capabilities.protocolVersion,1);
  const [delayed,models]=await Promise.all([session.state(),session.getAvailableModels()]);
  assert.equal(delayed.sessionId,state.sessionId);assert.equal(models.length,5);
  const text:string[]=[];assert.deepEqual(await session.prompt('before config',delta=>text.push(delta)),{status:'succeeded'});
  const config=await session.configure(7,{model:{provider:'fixture-adapter',id:'other'},thinkingLevel:'low',activeTools:['read','write']});
  assert.equal(config.revision,7);assert.equal(config.outcome,'applied');assert.deepEqual(config.requestedTools,['read','write']);
  assert.deepEqual(config.activeTools,['read']);assert.deepEqual(config.mismatchedTools,['write']);
  assert.equal(config.state.model?.id,'other');assert.equal(config.state.thinkingLevel,'low');assert.equal(config.state.sessionId,state.sessionId);
  assert.deepEqual(await session.prompt('after config',delta=>text.push(delta)),{status:'succeeded'});assert.deepEqual(text,['fixture response','fixture response']);
  const trace=(await readFile(join(cwd,'fixture-transport.jsonl'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  assert.deepEqual(trace.map(e=>e.op),['open','prompt','configure','prompt']);assert.equal(new Set(trace.map(e=>e.pid)).size,1);assert.equal(trace.at(-1)?.model,'other');
});

test('real worker client forwards waiting input and notifications, duplicate/unknown replies, and an abort without interrupting the next turn', {timeout:12000}, async t=>{
  const questions:PromptUI[]=[];const {session}=await open(t,{onUiRequest:request=>questions.push(request)});
  const running=session.prompt('need-operator',()=>{});void running.catch(()=>{});
  await until(()=>questions.length===2);const [notice,question]=questions;
  assert.equal(notice.method,'notify');assert.equal(notice.expectsResponse,false);assert.equal(question.method,'input');assert.equal(question.expectsResponse,true);
  await assert.rejects(session.prompt('second simultaneous',()=>{}));
  assert.equal(await session.respondToUi(notice.requestId,'resolved','not expected'),'unknown_request');
  assert.equal(await session.respondToUi(question.requestId,'resolved','yes'),'accepted');
  assert.equal(await session.respondToUi(question.requestId,'dismissed'),'already_resolved');
  assert.equal(await session.respondToUi('ui-no-such-request','cancelled'),'unknown_request');
  assert.deepEqual(await running,{status:'succeeded'});
  const cancelled=session.prompt('need-operator',()=>{});void cancelled.catch(()=>{});
  await until(()=>questions.length===4);await session.abort();assert.deepEqual(await cancelled,{status:'cancelled'});
  assert.equal(await session.respondToUi(questions[3].requestId,'resolved','too late'),'already_resolved');
  assert.deepEqual(await session.prompt('next',()=>{}),{status:'succeeded'});
});

test('losing a child after partial output leaves the delivery unknown and cannot use the dead session again', {timeout:12000}, async t=>{
  const {session}=await open(t);const seen:string[]=[];
  await assert.rejects(session.prompt('close-transport',delta=>seen.push(delta)));
  assert.deepEqual(seen,['fixture delta before exit']);await assert.rejects(session.state());
  await assert.rejects(session.prompt('must not repeat',()=>{}));
});

test('SDK transport retains UTF-8 fragments and refuses raw provider errors in ordinary failed replies', {timeout:12000}, async t=>{
  const {session}=await open(t);const pieces:string[]=[];
  assert.deepEqual(await session.prompt('utf8-fragments',x=>pieces.push(x)),{status:'succeeded'});assert.deepEqual(pieces,['line\u2028break🙂']);
  const result=await session.prompt('reject-fixture',assert.fail);assert.equal(result.status,'failed');
  assert.doesNotMatch(JSON.stringify(result),/raw fixture-secret/);
});

for (const kind of ['steer','follow_up'] as const) test(`SDK ${kind} waits for matching delivery, independent of input text or concurrent submits`, {timeout:12000}, async t=>{
  const {session}=await open(t);assert.equal(session.canSendInFlight(),false);
  const prompt=session.prompt('wait-for-stop',()=>{});void prompt.catch(()=>{});
  await until(()=>session.canSendInFlight());const pending=session.sendInFlight(kind,'wait-for-stop');
  assert.equal(await session.sendInFlight(kind,'racing supplement'),'rejected');assert.equal(await pending,'delivered');
  await session.abort();assert.deepEqual(await prompt,{status:'cancelled'});
});

for(const message of ['declined','server-rejected','loss-before-ack','loss-after-ack'] as const) test(`SDK supplemental input has a definite outcome classification for ${message}`, {timeout:12000}, async t=>{
  const {session}=await open(t),prompt=session.prompt('wait-for-stop',()=>{});void prompt.catch(()=>{});
  await until(()=>session.canSendInFlight());
  const expected=message==='declined'?'not_delivered':message==='server-rejected'?'rejected':'unknown';
  assert.equal(await session.sendInFlight('steer',message),expected);
  if(expected==='unknown')await assert.rejects(prompt);else{await session.abort();assert.deepEqual(await prompt,{status:'cancelled'});}
});

test('SDK UI question waits for matching tool evidence, ignores duplicate form events and treats late responses as harmless', {timeout:12000}, async t=>{
  const questions:Parameters<NonNullable<WorkerSessionOptions['onHumanQuestion']>>[0][]=[];
  const {session}=await open(t,{tools:['ask_human'],onHumanQuestion:q=>questions.push(q)});
  assert.deepEqual(await session.prompt('operator-expiry',()=>{}),{status:'succeeded'});
  assert.equal(questions.length,1);assert.equal(await questions[0].completion,'expired');assert.equal(questions[0].respond({kind:'answer',text:'too late'}),false);
  const answer=session.prompt('operator-answer',()=>{});void answer.catch(()=>{});await until(()=>questions.length===2);
  assert.equal(questions[1].respond({kind:'answer',text:'yes'}),true);assert.equal(questions[1].respond({kind:'answer',text:'duplicate'}),false);
  assert.equal(await questions[1].completion,'answered');assert.deepEqual(await answer,{status:'succeeded'});
  const cancelled=session.prompt('operator-stop',()=>{});void cancelled.catch(()=>{});await until(()=>questions.length===3);await session.abort();
  assert.equal(questions[2].respond({kind:'dismiss'}),false);assert.equal(await questions[2].completion,'cancelled');
  assert.deepEqual(await cancelled,{status:'cancelled'});assert.deepEqual(await session.prompt('after answers',()=>{}),{status:'succeeded'});
});

test('an accepted UI reply does not invent an answer outcome when worker disconnects before the corresponding tool settles', {timeout:12000}, async t=>{
  const received=Promise.withResolvers<Parameters<NonNullable<WorkerSessionOptions['onHumanQuestion']>>[0]>();
  const {session}=await open(t,{tools:['ask_human'],onHumanQuestion:q=>received.resolve(q)});
  const prompt=session.prompt('operator-loss',()=>{});void prompt.catch(()=>{});const q=await received.promise;
  assert.equal(q.respond({kind:'answer',text:'fixture answer'}),true);assert.equal(await q.completion,'unknown');await assert.rejects(prompt);
});

for (const [label,instructions] of [['not_needed','fixture-empty-compaction'],['succeeded',''],['unknown','fixture-compaction-loss']] as const)
  test(`SDK compaction distinguishes ${label} without repeating the command`, {timeout:12000}, async t=>{
    const {session}=await open(t,{instructions});assert.equal(await session.compact(),label);
    if(label==='unknown')await assert.rejects(session.prompt('unexpected automatic retry',()=>{}));
  });
