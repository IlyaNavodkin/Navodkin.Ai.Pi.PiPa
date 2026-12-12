import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdir,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {makeCoreWorkerFixture,until} from './fixtures/core-worker-harness.mjs';

const settings=(name,tools)=>({name,description:'',avatar:'grid',avatarTone:'dusk',model:'local-fixture/example',thinking:'low',instructions:'Synthetic',piTools:tools,mcpTools:[]});
const send=(core,id,message)=>core.request({type:'turn.send',conversationId:id,requestId:randomUUID(),message});
const list=(core,id)=>core.request({type:'snapshot',conversationId:id});
const settled=(core,id,turnId)=>until(async()=>{const turn=(await list(core,id)).turns.find(t=>t.id===turnId);return turn?.status==='succeeded'&&turn;});
test('real Core IPC agent binding retires old SDK session and retains chat identity, mode, transcript and tools in Ask',async t=>{
  const f=await makeCoreWorkerFixture(t);let core=f.start();
  const project=await core.request({type:'project.create',root:f.project});
  const chat=await core.request({type:'conversation.create',projectId:project.id});
  const first=await send(core,chat.id,'first retained request');await settled(core,chat.id,first.id);
  const id='revision-r7-fixture';
  await core.request({type:'agent.save',id,expectedVersion:0,settings:settings('Agent 7',['read','write'])});
  const {revisions:[revision]}=await core.request({type:'agent.publish',id,expectedVersion:1});
  const inFlight=await send(core,chat.id,'fixture timeline');
  await until(async()=>{const t=(await list(core,chat.id)).turns.find(v=>v.id===inFlight.id);return t?.feed?.some(v=>v.kind==='tool')&&t;});
  const assignment={type:'conversation.agent',conversationId:chat.id,agentRevisionId:revision.id,expectedVersion:0};
  await assert.rejects(core.request(assignment),/свободном/i);
  await f.releaseFault();await settled(core,chat.id,inFlight.id);
  await core.request({type:'conversation.mode',conversationId:chat.id,mode:'ask',expectedVersion:0});
  const assigned=await core.request(assignment);
  assert.equal(assigned.id,chat.id);assert.equal(assigned.mode,'ask');assert.equal(assigned.agentBindingVersion,1);
  assert.equal(assigned.agentRevisionId,revision.id);
  const second=await send(core,chat.id,'ask to inspect fixture');await settled(core,chat.id,second.id);
  const trace=(await f.readTrace()).filter(e=>e.kind==='prompt');
  assert.ok(trace.at(-1).prefix.includes('first retained request'));
  assert.deepEqual(trace.at(-1).tools,['read']);
  assert.notEqual(trace.at(-1).pid,trace[0].pid);
  await assert.rejects(core.request({...assignment,agentRevisionId:null}),/изменилось/i);
  await core.close();core=f.start();
  assert.equal((await list(core,chat.id)).conversations.find(c=>c.id===chat.id).agentBindingVersion,1);
  assert.equal((await list(core,chat.id)).turns.length,3);
  assert.equal((await core.request({...assignment,expectedVersion:1,agentRevisionId:null})).mode,'ask');
});

test('real Core pages 24 rows, keeps a small shell and searches real earlier turns without cross-chat anchors',async t=>{
  const f=await makeCoreWorkerFixture(t);const initial=f.start();
  const project=await initial.request({type:'project.create',root:f.project}),chat=await initial.request({type:'conversation.create',projectId:project.id});
  const foreign=await initial.request({type:'conversation.create',projectId:project.id});
  await initial.close();
  // Seed through the same Store methods so this test measures paging, not 53 vendor roundtrips.
  const {Store}=await import('../../packages/core/store.ts');
  const store=new Store(join(f.profile,'state.sqlite'));
  const sample=[];
  try{
    for(let i=0;i<53;i++){
      const turn=store.enqueue(chat.id,randomUUID(),i===6?'РУССКИЙ маркер':'Fixture request '+i).turn;
      store.state(turn.id,'running');store.append(turn.id,'Response '+i);store.state(turn.id,'succeeded');sample.push(turn.id)
    }
    const other=store.enqueue(foreign.id,randomUUID(),'not shared as cursor').turn;
    store.state(other.id,'cancelled')
  }finally{store.close()}
  const core=f.start(),first=await core.request({type:'chat.history.page',conversationId:chat.id});
  assert.equal((await core.request({type:'snapshot',view:'shell'})).turns.length,2);
  assert.deepEqual(first.turns.map(v=>v.id),sample.slice(29));
  const second=await core.request({type:'chat.history.page',conversationId:chat.id,before:first.before});
  const third=await core.request({type:'chat.history.page',conversationId:chat.id,before:second.before});
  assert.deepEqual([...third.turns,...second.turns,...first.turns].map(v=>v.id),sample);
  assert.equal(third.before,undefined);
  assert.ok((await core.request({type:'chat.history.page',conversationId:chat.id,around:sample[6]})).turns.some(v=>v.id===sample[6]));
  await assert.rejects(core.request({type:'chat.history.page',conversationId:foreign.id,before:first.before}));
  const search=await core.request({type:'chat.history.search',query:'русский МАРКЕР'});
  assert.deepEqual(search.hits.map(v=>v.turnId),[sample[6]]);
  const repeated=await core.request({type:'chat.history.search',query:'Response 15'});
  assert.deepEqual(repeated.hits.map(v=>v.turnId),[sample[15]]);
});

test('skill reveal resolves only a current cached local candidate; removed package and caller paths are refused',async t=>{
  const f=await makeCoreWorkerFixture(t),folder=join(f.project,'.pi','skills','r7-sample'),file=join(folder,'SKILL.md');
  await mkdir(folder,{recursive:true});
  await writeFile(file,'---\nname: r7-sample\ndescription: A sample fixture\n---\n\nSimple skills fixture.\n');
  const core=f.start();
  const project=await core.request({type:'project.create',root:f.project});
  const {candidates}=await core.request({type:'skill.list',projectId:project.id});
  const candidate=candidates.find(c=>c.name==='r7-sample');assert.ok(candidate);
  const action={type:'skill.reveal.path',candidateId:candidate.id,projectId:project.id};
  assert.equal((await core.request(action)).directory,folder);
  await assert.rejects(core.request({...action,projectId:undefined}));
  await assert.rejects(core.request({...action,directory:folder}));
  await rm(file);
  await assert.rejects(core.request(action));
});

test('real SDK catalogue returns optional provider-owned model data; no invented registry metadata',async t=>{
  const f=await makeCoreWorkerFixture(t),core=f.start();
  const {models}=await core.request({type:'pi.models.list'});
  assert.ok(models.every(v=>v.provider==='local-fixture'));
  assert.equal(models.find(v=>v.id.endsWith('/example')).contextWindow,8192);
  assert.equal(models.find(v=>v.id.endsWith('/example')).vision,true);
  assert.equal(models.find(v=>v.id.endsWith('/second')).vision,false);
});
