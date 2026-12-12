import {randomUUID} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {makeCoreWorkerFixture,until} from './fixtures/core-worker-harness.mjs';

async function addProject(core,path){return core.request({type:'project.create',root:path})}
async function addChat(core,projectId,agentRevisionId){return core.request({type:'conversation.create',projectId,
  ...(agentRevisionId?{agentRevisionId}:{})})}
async function send(core,conversationId,message){return core.request({type:'turn.send',conversationId,requestId:randomUUID(),message})}
async function turn(core,conversationId,id){return (await core.request({type:'snapshot',conversationId})).turns.find(turn=>turn.id===id)}
function change(core,kind,projectId,id,action){return core.request({type:'workspace.shelf.change',kind,projectId,id,action})}

test('real Core pins and archives only the selected item across restart without changing files, other chats, or workflow definitions',async t=>{
  const f=await makeCoreWorkerFixture(t),other=join(f.dir,'other project');
  await mkdir(other);const synthetic=join(f.project,'keep.txt');await writeFile(synthetic,'Hands off');
  let core=f.start();const a=await addProject(core,f.project),b=await addProject(core,other);
  const one=await addChat(core,a.id),two=await addChat(core,a.id),foreign=await addChat(core,b.id);
  assert.ok((await core.request({type:'workspace.shelf.list'})).entries.every(e=>!e.archived));
  await change(core,'chat',a.id,one.id,'pin');
  await assert.rejects(change(core,'chat',b.id,one.id,'archive'),/проекте/i);
  await change(core,'chat',a.id,one.id,'archive');
  assert.deepEqual((await core.request({type:'snapshot'})).conversations.map(c=>c.id),[two.id,foreign.id]);
  await assert.rejects(send(core,one.id,'Must not start'),/архиве/i);
  const graph={name:'Synthetic workflow',nodes:[
    {id:'start',kind:'start',label:'Start',position:{x:0,y:0},detail:''},
    {id:'approval',kind:'approval',label:'Approval',position:{x:1,y:0},detail:'Confirm this fixture'},
    {id:'end',kind:'end',label:'End',position:{x:2,y:0},detail:''}],
    edges:[
      {id:'start-approval',source:'start',target:'approval',branch:'next'},
      {id:'approve-end',source:'approval',target:'end',branch:'approve'},
      {id:'reject-end',source:'approval',target:'end',branch:'reject'},
    ]};
  const id=randomUUID();await core.request({type:'workflow.save',id,expectedVersion:0,graph});
  const {revisions:[revision]}=await core.request({type:'workflow.publish',id,expectedVersion:1});
  const start=projectId=>core.request({type:'workflow.run.start',projectId,revisionId:revision.id,requestId:randomUUID(),input:''});
  const active=await start(a.id),completed=await start(a.id),otherRun=await start(b.id);
  await assert.rejects(change(core,'run',a.id,active.id,'archive'),/ожидающий/i);
  await assert.rejects(change(core,'run',b.id,completed.id,'pin'),/проекте/i);
  await change(core,'run',a.id,completed.id,'pin');
  const approval=completed.approvals[0];
  await core.request({type:'workflow.approval.decide',approvalId:approval.id,expectedVersion:approval.version,
    evidenceHash:approval.evidenceHash,decision:'approve',requestId:randomUUID()});
  await until(async()=>{const run=await core.request({type:'workflow.run.get',runId:completed.id});return run.status==='succeeded'&&run});
  await change(core,'run',a.id,completed.id,'archive');
  await assert.rejects(core.request({type:'workflow.run.get',runId:completed.id}),/архиве/i);
  assert.equal((await core.request({type:'workflow.revision.get',revisionId:revision.id})).id,revision.id);
  await core.close();core=f.start();
  let shelf=(await core.request({type:'workspace.shelf.list'})).entries;
  assert.deepEqual(shelf.filter(r=>r.archived).map(r=>r.id).sort(),[one.id,completed.id].sort());
  assert.ok(shelf.filter(r=>r.archived).every(r=>r.pinned&&r.projectId===a.id));
  assert.deepEqual((await core.request({type:'workflow.run.list',projectId:a.id})).runs.map(r=>r.id),[active.id]);
  assert.deepEqual((await core.request({type:'workflow.run.list',projectId:b.id})).runs.map(r=>r.id),[otherRun.id]);
  assert.ok(!(await core.request({type:'snapshot'})).conversations.some(c=>c.id===one.id));
  await change(core,'chat',a.id,one.id,'restore');await change(core,'run',a.id,completed.id,'restore');
  shelf=(await core.request({type:'workspace.shelf.list'})).entries;
  assert.ok(shelf.filter(r=>r.id===one.id||r.id===completed.id).every(r=>r.pinned&&!r.archived));
  await change(core,'chat',a.id,one.id,'unpin');
  assert.equal((await core.request({type:'workspace.shelf.list'})).entries.find(r=>r.id===one.id).pinned,false);
  assert.ok((await core.request({type:'snapshot'})).conversations.some(c=>c.id===one.id));
  assert.equal((await core.request({type:'workflow.run.get',runId:completed.id})).status,'succeeded');
  assert.equal(await readFile(synthetic,'utf8'),'Hands off');
});

test('actual SDK worker/Core retain ordered tool and text pieces with another queued prompt and no private activity data',async t=>{
  const f=await makeCoreWorkerFixture(t);let core=f.start();
  const project=await addProject(core,f.project),chat=await addChat(core,project.id);
  const first=await send(core,chat.id,'fixture timeline');
  const intermediate=await until(async()=>{const x=await turn(core,chat.id,first.id);
    return x?.feed?.some(e=>e.kind==='tool'&&e.tool.status==='running')&&x;});
  assert.equal(intermediate.text,'Prior section');
  await assert.rejects(change(core,'chat',project.id,chat.id,'archive'),/завершите/i);
  const second=await send(core,chat.id,'another question');
  await f.releaseFault();
  const last=await until(async()=>{const x=await turn(core,chat.id,second.id);return x?.status==='succeeded'&&x;});
  const final=await turn(core,chat.id,first.id);
  assert.deepEqual(final.feed.map(e=>e.kind),['prompt','state','thinking','thinking','text','tool','tool','text','state']);
  assert.ok(final.feed[5].seq<last.feed[0].seq&&last.feed[0].seq<final.feed[6].seq);
  assert.equal(final.text.slice(final.feed[4].start,final.feed[4].end),'Prior section');
  assert.equal(final.text.slice(final.feed[7].start,final.feed[7].end),'Fixture reply');
  assert.doesNotMatch(JSON.stringify(final),/FIXTURE_PRIVATE_/);
  const raw=new DatabaseSync(join(f.profile,'state.sqlite'),{readOnly:true});
  try {assert.doesNotMatch(JSON.stringify(raw.prepare('SELECT data FROM chat_feed UNION ALL SELECT activity FROM turns').all()),/FIXTURE_PRIVATE_/);}
  finally{raw.close()}
  await core.close();core=f.start();assert.deepEqual(await turn(core,chat.id,first.id),final);
});

test('actual Core-to-SDK Ask does not authorize a child even when the published Work agent allows it',async t=>{
  const f=await makeCoreWorkerFixture(t),core=f.start(),project=await addProject(core,f.project);
  const id='local-ask-fixture',settings={name:'Ask fixture',description:'',avatar:'grid',avatarTone:'dusk',
    model:'local-fixture/example',thinking:'low',instructions:'Synthetic fixture.',piTools:['read','subagent'],mcpTools:[]};
  await core.request({type:'agent.save',id,expectedVersion:0,settings});
  const {revisions:[revision]}=await core.request({type:'agent.publish',id,expectedVersion:1});
  const ask=await addChat(core,project.id,revision.id);
  await core.request({type:'conversation.mode',conversationId:ask.id,mode:'ask',expectedVersion:0});
  const restricted=await send(core,ask.id,'fixture delegate');
  const done=await until(async()=>{const x=await turn(core,ask.id,restricted.id);return x?.status==='succeeded'&&x;});
  assert.ok(!done.feed.some(e=>e.kind==='child'||e.kind==='tool'&&e.tool.name==='subagent'));
  assert.equal((await core.request({type:'snapshot'})).conversations.filter(c=>c.managedSubagentId).length,0);
});
