import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PiWorkerSession } from '../../packages/pi-adapter/src/worker-session.js';
import { makeCoreWorkerFixture } from './fixtures/core-worker-harness.mjs';
const workerPath=fileURLToPath(new URL('../../packages/pi-worker/src/main.ts',import.meta.url));
const sourceLoader=new URL('../../scripts/runtime/source-loader.mjs',import.meta.url).href;
const sdkFixtureLoader=new URL('./fixtures/sdk-fixture-loader.mjs',import.meta.url).href;
async function worker(t,fixture,tools) {
  const sessionDir=join(fixture.dir,'worker-only-session');await mkdir(sessionDir);
  return (await PiWorkerSession.open({workerPath,execArgv:['--disable-warning=ExperimentalWarning','--import',sourceLoader,'--import',sdkFixtureLoader],
    agentDir:fixture.agentDir,cwd:fixture.project,sessionDir,version:1,tools,extensionPaths:[],skills:[],instructions:''})).session;
}

test('real SDK command loop reports a denied outside-ceiling name separately from a retained live permission and never reuses a retired worker', {timeout:16_000}, async t=>{
  const f=await makeCoreWorkerFixture(t),session=await worker(t,f,['read','write']);
  try {
    const request=await session.configure(1,{activeTools:['read','fixture-unselected']});
    assert.deepEqual(request.activeTools,['read']);assert.equal(request.outcome,'applied');assert.equal(request.reason,'confirmed');
    assert.deepEqual(request.deniedTools,['fixture-unselected']);assert.deepEqual(request.residualTools,[]);
    const restored=await session.configure(2,{activeTools:['read','write']});assert.equal(restored.outcome,'applied');
    await f.injectFault({point:'set-tools',behavior:'retain'});
    const uncertainty=await session.configure(3,{activeTools:['read']});
    assert.equal(uncertainty.outcome,'partial');assert.equal(uncertainty.reason,'residual_capability');assert.deepEqual(uncertainty.residualTools,['write']);
    assert.deepEqual(uncertainty.deniedTools,[]);
    const retry=await session.configure(4,{activeTools:['read']});assert.equal(retry.reason,'retirement_required');
    assert.equal((await session.prompt('no prompt on retired process',()=>{})).status,'failed');
    assert.equal((await f.readTrace()).some(e=>e.kind==='prompt'),false);
  } finally {await session.close();}
});

test('real client timeout drops the late response from a live SDK setter and prevents any dispatch to that worker', {timeout:17_000}, async t=>{
  const f=await makeCoreWorkerFixture(t),session=await worker(t,f,['read']);
  let released=false;
  try {
    await f.injectFault({point:'set-model',behavior:'hold'});
    // Only the client clock is simulated; the child performs the real command and later emits a real reply.
    t.mock.timers.enable({apis:['setTimeout']});
    const request=session.configure(1,{model:{provider:'local-fixture',id:'second'},thinkingLevel:'high'});
    const outcome=assert.rejects(request,/time|timed/i);
    const end=Date.now()+5000;
    for(;;){if((await f.readTrace()).some(e=>e.kind==='fixture-fault'&&e.behavior==='hold'))break;
      assert.ok(Date.now()<end,'setter never entered');await setImmediate();}
    t.mock.timers.tick(30_010);await outcome;
    await f.releaseFault();released=true;t.mock.timers.reset();
    await assert.rejects(session.state(),/time|timed/i);
    await assert.rejects(session.prompt('do not reuse timed-out configuration',()=>{}),/time|timed/i);
    assert.equal((await f.readTrace()).some(e=>e.kind==='prompt'),false);
  } finally {
    t.mock.timers.reset();if(!released)await f.releaseFault().catch(()=>{});await session.close();
  }
});
