import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Core } from '../../packages/core/core.js';
import { createPiRuntime } from '../../packages/pi-adapter/src/runtime.js';
import { makeCoreWorkerFixture, until } from './fixtures/core-worker-harness.mjs';
const workerPath=fileURLToPath(new URL('../../packages/pi-worker/src/main.ts',import.meta.url));
const loaders=['--disable-warning=ExperimentalWarning','--import',new URL('../../scripts/runtime/source-loader.mjs',import.meta.url).href,
  '--import',new URL('./fixtures/sdk-fixture-loader.mjs',import.meta.url).href];

test('Core revokes old Work broker authority on Ask, never authorizes in Ask and releases provisional grants after an unverified Work request', {timeout:20_000}, async t=>{
  const f=await makeCoreWorkerFixture(t),runtime=createPiRuntime({workerPath,workerExecArgv:loaders,agentDir:f.agentDir});
  const leases=[];const core=new Core(f.profile,runtime.open,()=>{},runtime.models,{
    async authorize(scope){
      const slot={scope,revoked:false};leases.push(slot);
      // Only local authority callbacks are observed. No browser server, endpoint or input is ever used.
      return {env:{PIPA_BROWSER_ENDPOINT:'\\\\.\\pipe\\verified-local-fixture',PIPA_BROWSER_TOKEN:'synthetic-fixture-token'},release(){slot.revoked=true;}};
    },async close(){}
  },undefined,runtime.clone);
  try {
    const project=await core.handle({type:'project.create',root:f.project});
    await core.handle({type:'agent.save',id:'lease-fixture',expectedVersion:0,settings:{name:'Lease fixture',description:'',avatar:'grid',avatarTone:'dusk',
      model:'default',thinking:'default',instructions:'Only the synthetic browser scope is tested.',piTools:['read','browser','browser_input'],mcpTools:[]}});
    const agent=await core.handle({type:'agent.publish',id:'lease-fixture',expectedVersion:1});
    const chat=await core.handle({type:'conversation.create',projectId:project.id,agentRevisionId:agent.revisions[0].id});
    const state=()=>core.handle({type:'snapshot',conversationId:chat.id});
    const send=(message)=>core.handle({type:'turn.send',conversationId:chat.id,requestId:randomUUID(),message});
    const change=(mode,expectedVersion)=>core.handle({type:'conversation.mode',conversationId:chat.id,mode,expectedVersion});
    const running=await send('hold fixture turn');
    await until(()=>leases[0]?.scope.active?.());assert.equal(leases[0].scope.active(),running.id);
    await assert.rejects(change('ask',0));assert.equal(leases[0].revoked,false);
    await core.handle({type:'turn.abort',conversationId:chat.id,turnId:running.id});
    await until(async()=>{const {turns}=await state();return turns[0]?.status==='cancelled';});
    await until(async()=>{const d=await core.handle({type:'workspace.diagnostics'});return d.pi.active===0&&d.pi.idle===1;});
    const lowered=await change('ask',0);assert.equal(lowered.mode,'ask');assert.equal(leases[0].revoked,true);assert.equal(leases[0].scope.active(),false);
    await f.injectFault({point:'open',behavior:'refuse'});
    await assert.rejects(change('work',1));
    assert.equal(leases.length,2);assert.equal(leases[1].revoked,true);assert.equal(leases[1].scope.active(),false);
    const safe=await send('only Ask after failed Work');
    await until(async()=>{const {turns}=await state();return turns.some(r=>r.id===safe.id&&r.status==='succeeded');});
    assert.equal(leases.length,2);assert.ok(leases.every(lease=>lease.revoked&&!lease.scope.active()));
    assert.deepEqual((await state()).modeChanges.map(e=>e.mode),['ask']);
    const scopes=(await f.readTrace()).filter(x=>x.kind==='prompt').map(p=>p.tools);
    assert.ok(scopes[0].some(name=>name.startsWith('browser_')));assert.deepEqual(scopes[1],['read']);
  } finally {await core.close();}
});
