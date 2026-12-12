import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPiRuntime } from '../../packages/pi-adapter/src/runtime.js';

const workerPath=fileURLToPath(new URL('../../packages/pi-worker/src/main.ts',import.meta.url));
const sourceLoader=new URL('../../scripts/runtime/source-loader.mjs',import.meta.url).href;
const fixtureLoader=new URL('./fixtures/sdk-fixture-loader.mjs',import.meta.url).href;

test('actual SDK-worker entry binds pinned API, reconfigures without another PID, bridges input and forks the confirmed transcript', {timeout:14000}, async()=>{
  const base=await mkdtemp(join(tmpdir(),'pi-pa-sdk-entry-'));
  let session;
  try {
    const cwd=join(base,'project'), agentDir=join(base,'agent'), sessionDir=join(base,'history');
    await mkdir(cwd);await mkdir(agentDir);
    const runtime=createPiRuntime({workerPath,agentDir,workerExecArgv:['--disable-warning=ExperimentalWarning','--import',sourceLoader,'--import',fixtureLoader]});
    const agent={name:'Local example',description:'',avatar:'initials',avatarTone:'fern',model:'default',thinking:'default',instructions:'Fixed operator instructions.',
      piTools:['read','write','ask_human'],mcpTools:[]};
    const questions=[];
    const opts={cwd,sessionDir,agent,mode:'work',onHumanQuestion:q=>{questions.push(q.completion);assert.equal(q.question,'Confirm fixture answer?');
      assert.equal(q.respond({kind:'answer',text:'Approved test content'}),true);assert.equal(q.respond({kind:'answer',text:'duplicate'}),false)}};
    session=await runtime.open(opts);
    assert.equal((await session.prompt('ask the operator',()=>{})).status,'succeeded');assert.deepEqual(await Promise.all(questions),['answered']);
    const model=await session.configureLive(1,{model:'local-fixture/second',thinking:'high'});
    assert.equal(model.outcome,'applied');assert.equal(model.state.model.id,'second');assert.equal(model.state.thinkingLevel,'high');
    await session.rebindLive({...opts,mode:'ask',agent:{...agent,piTools:['read','ask_human']},configuration:{model:'local-fixture/second',thinking:'high'}});
    assert.equal((await session.prompt('read after rebind',()=>{})).status,'succeeded');
    assert.equal(await session.compact(),'succeeded');
    await session.close();session=undefined;
    const example=join(base,'branch');await runtime.clone({cwd,sourceDir:sessionDir,targetDir:example});
    const trace=(await readFile(join(cwd,'worker-entry-trace.jsonl'),'utf8')).trim().split('\n').map(l=>JSON.parse(l));
    const original=trace.filter(x=>!x.ephemeral);assert.equal(new Set(original.map(x=>x.pid)).size,1);
    assert.equal(new Set(original.filter(x=>x.kind==='sdk-open').map(x=>x.sessionId)).size,1);
    const prompts=trace.filter(x=>x.kind==='prompt');assert.match(prompts[0].section,/Mode: Work/);assert.match(prompts[1].section,/Mode: Ask/);
    assert.deepEqual(prompts[1].tools,['read','ask_human']);assert.equal(prompts[1].model,'second');
    assert.deepEqual((await runtime.models({cwd})).map(x=>x.id),['local-fixture/example','local-fixture/second']);
  } finally {await session?.close();await rm(base,{recursive:true,force:true});}
});
