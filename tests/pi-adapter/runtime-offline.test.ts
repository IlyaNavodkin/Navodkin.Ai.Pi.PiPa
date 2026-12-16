import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AgentSettings } from '../../packages/contracts/index.js';
import { PiConfigurationError, preparePiSession } from '../../packages/pi-adapter/src/index.js';
import { createPiRuntime } from '../../packages/pi-adapter/src/runtime.js';
import { readWorkspaceContext } from '../../packages/pi-adapter/src/workspace-context.js';
import { fixtureWorker, workerDirectory } from '../fixtures/worker-test-path.js';

const workerAgent:AgentSettings={name:'Local reviewer',description:'',avatar:'grid',avatarTone:'dusk',model:'default',thinking:'default',
  instructions:'Keep existing instructions.',piTools:['read','edit','write'],mcpTools:[]};

test('a deprecated transport preference cannot select a second execution backend',()=>{
  const key='PIPA_PI_TRANSPORT',original=process.env[key];
  try {
    for(const value of [undefined,'sdk','rpc','invalid']) {
      if(value===undefined)delete process.env[key];else process.env[key]=value;
      assert.equal(createPiRuntime().transport,'sdk');
    }
  } finally {if(original===undefined)delete process.env[key];else process.env[key]=original;}
});

test('SDK runtime verifies live configuration and Work→Ask grants across rebind on a single child with the real adapter', {timeout:14000}, async()=>{
  const {cwd,agentDir,sessionDir,cleanup}=await workerDirectory();
  try {
    const runtime=createPiRuntime({workerPath:fixtureWorker,agentDir});
    const initial={cwd,sessionDir,agent:workerAgent,mode:'work' as const};
    const session=await runtime.open(initial);
    try {
      assert.deepEqual(await session.prompt('before switch',()=>{}),{status:'succeeded'});
      assert.ok(session.configureLive&&session.rebindLive);
      const modelChange=await session.configureLive(5,{model:'fixture-adapter/other',thinking:'default'});
      assert.equal(modelChange.outcome,'applied');assert.equal(modelChange.state.model?.id,'other');
      assert.equal(modelChange.state.thinkingLevel,'off');assert.deepEqual(session.appliedConfiguration,{model:'fixture-adapter/other',thinking:'off'});
      await assert.rejects(session.rebindLive({...initial,sessionDir:join(cwd,'other-session')}),PiConfigurationError);
      const rebound=await session.rebindLive({...initial,mode:'ask',agent:{...workerAgent,piTools:['read']},configuration:{model:'fixture-adapter/other',thinking:'off'}});
      assert.equal(rebound,session);assert.deepEqual(await rebound.prompt('after switch',()=>{}),{status:'succeeded'});
      const audit=(await readFile(join(cwd,'fixture-transport.jsonl'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
      assert.deepEqual(audit.map(e=>e.op),['open','prompt','configure','rebind','prompt']);assert.equal(new Set(audit.map(e=>e.pid)).size,1);
      assert.deepEqual(audit[1].tools,['read','edit','write']);assert.deepEqual(audit[4].tools,['read']);
      assert.equal(readWorkspaceContext(audit[0].section)?.mode,'work');
      assert.deepEqual(readWorkspaceContext(audit[3].section),{mode:'ask',scope:'chat',tools:['read']});
    } finally {await session.close();}
  } finally {await cleanup();}
});

test('invalid SDK handshakes and missing binary do not silently fall back to a real RPC provider', {timeout:14000}, async()=>{
  const {cwd,agentDir,sessionDir,cleanup}=await workerDirectory();
  try {
    const runtime=createPiRuntime({workerPath:fixtureWorker,agentDir});
    await assert.rejects(runtime.open({cwd,sessionDir,agent:{...workerAgent,instructions:'fixture-wrong-handshake'}}),PiConfigurationError);
    const audit=(await readFile(join(cwd,'fixture-transport.jsonl'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
    assert.deepEqual(audit.map(e=>e.op),['open','close']);assert.equal(audit[0].pid,audit[1].pid);
    const missing=createPiRuntime({workerPath:join(cwd,'not-installed-worker.cjs'),agentDir});
    await assert.rejects(missing.models({cwd}),PiConfigurationError);
  } finally {await cleanup();}
});

test('aborted, unauthorized or malformed startup is declined before it can touch a workspace or start Pi',async()=>{
  const runtime=createPiRuntime({workerPath:fixtureWorker});
  const invalidPath={cwd:'\0',sessionDir:'\0'};
  const cancelled=Error('fixture already cancelled');
  await assert.rejects(runtime.open({...invalidPath,signal:AbortSignal.abort(cancelled)}),error=>error===cancelled);
  for(const agent of [{...workerAgent,piTools:['read,write']},{...workerAgent,mcpTools:['unselected-tool']}])
    await assert.rejects(runtime.open({...invalidPath,agent}),PiConfigurationError);
  for(const config of [{model:'no-slash',thinking:'default'},{model:'fixture/model',thinking:'unsupported'}])
    await assert.rejects(runtime.open({...invalidPath,agent:workerAgent,configuration:config}),PiConfigurationError);
});

test('Bash requires an explicit project chat in Work', async () => {
  const request = { cwd:'\0', sessionDir:'\0', agent:{ ...workerAgent, piTools:['bash'] } };
  for (const scope of ['workflow','subagent',undefined] as const) {
    await assert.rejects(preparePiSession({ ...request, mode:'work', scope }), /Bash/);
  }
  await assert.rejects(preparePiSession({ ...request, scope:'chat' }), /Bash/);
});

test('Ask refuses unscoped scope, unverified skills and any direct legacy or external capability request before creating launch state',async()=>{
  const missing={cwd:'\0',sessionDir:'\0',mode:'ask' as const};
  const readOnly={...workerAgent,piTools:['read']};
  for(const name of ['write','edit','powershell','bash','browser','browser_input','browser_navigation','subagent','future_fixture_tool']) {
    await assert.rejects(preparePiSession({...missing,agent:{...readOnly,piTools:['read',name]}}),PiConfigurationError);
  }
  await assert.rejects(preparePiSession({...missing,agent:{...readOnly,mcpTools:['unverified-fixture']}}),PiConfigurationError);
  await assert.rejects(preparePiSession({...missing,scope:'workflow',agent:readOnly}),PiConfigurationError);
  const {cwd,sessionDir,cleanup}=await workerDirectory();
  try{
    const opts={cwd,sessionDir,mode:'ask' as const,agent:readOnly};
    assert.deepEqual((await preparePiSession(opts)).inspection,{skillFiles:[]});
    const unverified={...opts,agent:{...readOnly,skillSnapshotIds:['a'.repeat(64)]},skills:[{name:'fixture',filePath:join(cwd,'SKILL.md')}]};
    await assert.rejects(preparePiSession(unverified),PiConfigurationError);
    const runtime=createPiRuntime({workerPath:fixtureWorker});
    await assert.rejects(runtime.open({...opts,agent:{...readOnly,instructions:'fixture-undemonstrated-inspection'}}),PiConfigurationError);
  } finally {await cleanup();}
});
