// Windows integration: use the actual private named pipe; never replace or enable it on Unix.
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {makeCoreWorkerFixture,until} from './fixtures/core-worker-harness.mjs';

async function addProject(core,path){return core.request({type:'project.create',root:path})}
async function addChat(core,projectId,agentRevisionId){return core.request({type:'conversation.create',projectId,
  ...(agentRevisionId?{agentRevisionId}:{})})}
async function send(core,conversationId,message){return core.request({type:'turn.send',conversationId,requestId:randomUUID(),message})}
async function turn(core,conversationId,id){return (await core.request({type:'snapshot',conversationId})).turns.find(turn=>turn.id===id)}
function change(core,kind,projectId,id,action){return core.request({type:'workspace.shelf.change',kind,projectId,id,action})}

if(process.platform!=='win32')throw Error('This test requires Windows and its genuine private named pipe.');
test('real Core links the actual child while it is still running; Ask cannot create it',async t=>{
  const f=await makeCoreWorkerFixture(t);let core=f.start();const project=await addProject(core,f.project);
  const id='local-delegation-fixture',settings={name:'Delegation fixture',description:'',avatar:'grid',avatarTone:'dusk',
    model:'local-fixture/example',thinking:'low',instructions:'Only synthetic fixture.',piTools:['read','subagent'],mcpTools:[]};
  await core.request({type:'agent.save',id,expectedVersion:0,settings});
  const {revisions:[revision]}=await core.request({type:'agent.publish',id,expectedVersion:1});
  const parent=await addChat(core,project.id,revision.id);
  const sent=await send(core,parent.id,'fixture delegate');
  const bind=await until(async()=>{const x=await turn(core,parent.id,sent.id);return x?.feed?.find(e=>e.kind==='child');});
  assert.equal(bind.projectId,project.id);assert.notEqual(bind.conversationId,parent.id);
  const child=await core.request({type:'snapshot',conversationId:bind.conversationId});
  assert.ok(child.conversations.find(c=>c.id===bind.conversationId&&c.projectId===project.id&&c.managedSubagentId));
  assert.equal(child.turns[0].id,bind.turnId);
  assert.ok(['queued','running'].includes(child.turns[0].status));
  await assert.rejects(send(core,bind.conversationId,'No manual send to managed child'),/чтения/i);
  await f.releaseFault();
  const final=await until(async()=>{const x=await turn(core,parent.id,sent.id);return x?.status==='succeeded'&&x;});
  const call=final.feed.find(e=>e.kind==='tool'&&e.tool.name==='subagent'&&e.tool.status==='running');
  assert.equal(call.tool.callKey,bind.callKey);assert.match(bind.callKey,/^[0-9a-f]{64}$/);
  assert.doesNotMatch(JSON.stringify(final),/fixture-delegation-1/);
  await core.close();core=f.start();
  assert.deepEqual((await turn(core,parent.id,sent.id)).feed,final.feed);
  const ask=await addChat(core,project.id,revision.id);
  await core.request({type:'conversation.mode',conversationId:ask.id,mode:'ask',expectedVersion:0});
  const restricted=await send(core,ask.id,'fixture delegate');
  const done=await until(async()=>{const x=await turn(core,ask.id,restricted.id);return x?.status==='succeeded'&&x;});
  assert.ok(!done.feed.some(e=>e.kind==='child'||e.kind==='tool'&&e.tool.name==='subagent'));
  assert.equal((await core.request({type:'snapshot'})).conversations.filter(c=>c.managedSubagentId).length,1);
});
