import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { CORE_SCHEMA_VERSION } from '../../packages/core/store.js';

const root=fileURLToPath(new URL('../../',import.meta.url));
const loader=new URL('../../scripts/runtime/source-loader.mjs',import.meta.url).href;
const entry=fileURLToPath(new URL('../../packages/core/index.ts',import.meta.url));
async function startCore(profile,onNotice) {
  // Start the actual product IPC handler. No Pi turn, shell, browser or MCP action
  // is submitted; only profile, workspace, chat and mode requests are exercised.
  const proc=fork(entry,[profile],{cwd:root,silent:true,execArgv:['--disable-warning=ExperimentalWarning','--import',loader],
    env:{PATH:process.env.PATH??'',HOME:profile,TMPDIR:tmpdir(),...(process.env.SystemRoot?{SystemRoot:process.env.SystemRoot}:{})}});
  const exited=once(proc,'exit');const pending=new Map();let err='';
  proc.stderr.on('data',v=>{err=(err+v).slice(-2000)});proc.stdout.resume();
  proc.on('message',m=>{if(m?.notice)onNotice?.(m.notice);const wait=pending.get(m?.id);if(!wait)return;pending.delete(m.id);clearTimeout(wait.timer); 'error' in m ? wait.reject(Error(m.error)) : wait.resolve(m.value)});
  proc.once('exit',()=>{for(const wait of pending.values()){clearTimeout(wait.timer);wait.reject(Error('Core exited: '+err))}pending.clear()});
  return {
    request(request){const id=randomUUID();return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{pending.delete(id);reject(Error('Core timed out: '+err))},8000);pending.set(id,{resolve,reject,timer});
      proc.send({id,request},e=>{if(e){clearTimeout(timer);pending.delete(id);reject(e)}});
    })},
    async close(){if(proc.connected)proc.disconnect();const guard=setTimeout(()=>proc.kill(),3000);
      try{const [code,signal]=await exited;assert.equal(code,0,err||'unexpected exit '+signal)}finally{clearTimeout(guard)}}
  };
}

test('real child-process handshake creates a project/chat, restarts and reads the saved profile',async()=>{
  const base=await mkdtemp(join(tmpdir(),'pi-pa-ipc-')),profile=join(base,'profile'),dir=join(base,'project');
  await mkdir(profile);await mkdir(dir);
  let core=await startCore(profile);
  try{
    assert.deepEqual((await core.request({type:'snapshot'})).projects,[]);
    const proj=await core.request({type:'project.create',root:dir});
    const chat=await core.request({type:'conversation.create',projectId:proj.id});
    assert.equal(chat.projectId,proj.id);
    const d=await core.request({type:'workspace.diagnostics'});
    const report=await core.request({type:'usage.report',days:7,interval:'day',group:'agent',projectId:proj.id});
    assert.equal(report.kind,'usage');assert.equal(report.timeline.length,7);assert.equal(report.total.output,0)
    await assert.rejects(core.request({type:'usage.report',days:2,interval:'day',group:'agent'}))
    await assert.rejects(core.request({type:'conversation.mode',conversationId:chat.id,mode:'work',expectedVersion:99}))
    const logs=await core.request({type:'logs.read',projectId:proj.id,code:'PI-103'})
    assert.equal(logs.entries[0].code,'PI-103')
    assert.equal(d.projectCount,1);assert.equal(d.conversationCount,1);assert.equal(d.pi.active,0);
    await core.close();core=await startCore(profile);
    const snap=await core.request({type:'snapshot',conversationId:chat.id});
    assert.equal(snap.projects[0].id,proj.id);assert.equal(snap.conversations[0].id,chat.id);assert.equal(snap.turns.length,0);
  }finally{await core.close();await rm(base,{recursive:true,force:true})}
});

test('the real Core upgrades an original v28 database, preserves old messages and a new Ask preference across restart',async()=>{
  const base=await mkdtemp(join(tmpdir(),'pi-pa-migrate-')), path=join(base,'state.sqlite');
  await writeFile(path,gunzipSync(await readFile(new URL('./fixtures/profile-v28.sqlite.gz',import.meta.url))));
  const before=new DatabaseSync(path);try{assert.equal(before.prepare('PRAGMA user_version').get().user_version,28)}finally{before.close()}
  let core=await startCore(base);
  try{
    const snap=await core.request({type:'snapshot'}),chat=snap.conversations[0];
    assert.equal(chat.mode,'work');assert.equal(chat.modeVersion,0);
    const prior=(await core.request({type:'snapshot',conversationId:chat.id})).turns;
    assert.equal(prior[0].text,'fixture text');assert.equal(prior[0].message,'existing message');
    const req={type:'conversation.mode',conversationId:chat.id,expectedVersion:0,mode:'ask'};
    await assert.rejects(core.request({...req,mode:'other'}));
    const saved=await core.request(req);assert.equal(saved.mode,'ask');assert.equal(saved.modeVersion,1);
    await core.close();core=await startCore(base);const status=await core.request({type:'snapshot',conversationId:chat.id});
    assert.equal(status.conversations[0].mode,'ask');assert.equal(status.conversations[0].modeVersion,1);assert.deepEqual(status.turns,prior);
    await assert.rejects(core.request({...req,mode:'work'}));
    const after=await core.request({type:'conversation.mode',conversationId:chat.id,mode:'work',expectedVersion:1});
    assert.equal(after.mode,'work');assert.equal(after.modeVersion,2);
  }finally{await core.close();await rm(base,{recursive:true,force:true})}
});

test('R1 migration preserves the current Ask preference and does not invent the mode of historical turns',async()=>{
  const profile=await mkdtemp(join(tmpdir(),'pi-pa-r1-migrate-')),path=join(profile,'state.sqlite');
  let core;
  try {
    await writeFile(path,gunzipSync(await readFile(new URL('./fixtures/profile-v29.sqlite.gz',import.meta.url))));
    const before=new DatabaseSync(path,{readOnly:true});
    try {assert.equal(before.prepare('PRAGMA user_version').get().user_version,29);}finally{before.close();}
    core=await startCore(profile);
    const initial=await core.request({type:'snapshot'}), chat=initial.conversations[0];
    assert.equal(chat.mode,'ask');assert.equal(chat.modeVersion,1);
    const old=(await core.request({type:'snapshot',conversationId:chat.id}));
    assert.deepEqual(old.turns.map(t=>[t.message,t.text,t.mode]),[
      ['Before switching','Original first reply from R1',undefined],['After switching','Original second reply from R1',undefined],
    ]);
    assert.deepEqual(old.modeChanges??[],[]);
    await core.request({type:'conversation.mode',conversationId:chat.id,expectedVersion:1,mode:'work'});
    await core.close();core=await startCore(profile);const after=await core.request({type:'snapshot',conversationId:chat.id});
    assert.deepEqual(after.turns,old.turns);assert.equal(after.modeChanges?.length,1);
    assert.deepEqual(after.modeChanges?.map(x=>[x.previousMode,x.mode,x.version]),[['ask','work',2]]);
    const diagnostics=await core.request({type:'workspace.diagnostics'});assert.ok(diagnostics.schemaVersion>29);
  } finally {await core?.close();await rm(profile,{recursive:true,force:true});}
});

test('R2 SQLite v30 upgrade keeps the real Ask history and confirmed configuration without inventing a recovery state',async()=>{
  const profile=await mkdtemp(join(tmpdir(),'pi-pa-v30-migrate-')),path=join(profile,'state.sqlite');let core;
  try {
    await writeFile(path,gunzipSync(await readFile(new URL('./fixtures/profile-v30.sqlite.gz',import.meta.url))));
    const old=new DatabaseSync(path,{readOnly:true});
    try {assert.equal(old.prepare('PRAGMA user_version').get().user_version,30);}finally{old.close();}
    core=await startCore(profile);
    const saved=await core.request({type:'snapshot'}),[chat]=saved.conversations;
    assert.equal(chat.mode,'ask');assert.equal(chat.modeVersion,1);assert.equal(chat.configState,undefined);assert.equal(chat.runtimeBlocked,undefined);
    assert.deepEqual(chat.config,{model:'legacy-fixture/model',thinking:'low',version:1});assert.deepEqual(chat.appliedConfig,chat.config);
    assert.deepEqual(saved.turns.map(t=>[t.mode,t.status,t.text]),[['ask','succeeded','A historical Ask answer']]);
    assert.deepEqual(saved.modeChanges.map(x=>[x.conversationId,x.previousMode,x.mode,x.version]),[[chat.id,'work','ask',1]]);
    assert.equal((await core.request({type:'workspace.diagnostics'})).schemaVersion,CORE_SCHEMA_VERSION);
    await core.close();core=await startCore(profile);assert.deepEqual(await core.request({type:'snapshot'}),saved);
  } finally {await core?.close();await rm(profile,{recursive:true,force:true});}
});

test('real workspace IPC separates live workflow runs and chats by project and exposes a nested file preview',async()=>{
  const base=await mkdtemp(join(tmpdir(),'pi-pa-workbench-r4-')),profile=join(base,'profile'),a=join(base,'first'),b=join(base,'second');
  let core;
  try {
    await Promise.all([mkdir(profile),mkdir(join(a,'docs'),{recursive:true}),mkdir(b)]);
    await writeFile(join(a,'docs','note.txt'),'Synthetic file for the workbench');
    const announcements=[];core=await startCore(profile,n=>announcements.push(n));
    const one=await core.request({type:'project.create',root:a}),two=await core.request({type:'project.create',root:b});
    await core.request({type:'conversation.create',projectId:one.id});
    await core.request({type:'conversation.create',projectId:two.id});
    const id=randomUUID(), graph={
      name:'Approval without a model',
      nodes:['start','approval','end'].map((kind,x)=>({id:kind,kind,label:kind,position:{x,y:0},detail:x===1?'Confirm a synthetic task?':''})),
      edges:[
        {id:'start-approval',source:'start',target:'approval',branch:'next'},
        {id:'approve-end',source:'approval',target:'end',branch:'approve'},
        {id:'reject-end',source:'approval',target:'end',branch:'reject'},
      ],
    };
    await core.request({type:'workflow.save',id,expectedVersion:0,graph});
    const {revisions:[revision]}=await core.request({type:'workflow.publish',id,expectedVersion:1});
    const start=(projectId,input)=>core.request({type:'workflow.run.start',projectId,revisionId:revision.id,requestId:randomUUID(),input});
    const first=await start(one.id,'first independent run'),second=await start(one.id,'second independent run'),foreign=await start(two.id,'foreign');
    assert.deepEqual(announcements.map(n=>[n.scope,n.kind,n.targetId]),[first,second,foreign].map(r=>['run','questions',r.id]));
    assert.doesNotMatch(JSON.stringify(announcements),/Approval without a model|first independent run|Confirm a synthetic/)
    const {runs}=await core.request({type:'workflow.run.list',projectId:one.id});
    assert.deepEqual(new Set(runs.map(run=>run.id)),new Set([first.id,second.id]));
    assert.equal(runs.every(run=>run.status==='waiting_approval'),true);
    assert.deepEqual((await core.request({type:'workflow.run.list',projectId:two.id})).runs.map(run=>run.id),[foreign.id]);
    assert.deepEqual((await core.request({type:'human.questions.list'})).questions,[]);
    const sub=await core.request({type:'project.files.list',projectId:one.id,segments:['docs']});
    assert.equal(sub.status,'ok');assert.deepEqual(sub.entries,[{name:'note.txt',type:'file'}]);
    const preview=await core.request({type:'project.files.read',projectId:one.id,segments:['docs','note.txt']});
    assert.equal(preview.status,'ok');assert.equal(preview.text,'Synthetic file for the workbench');
    assert.equal((await core.request({type:'project.files.read',projectId:two.id,segments:['docs','note.txt']})).status,'not_found');
  } finally {await core?.close();await rm(base,{recursive:true,force:true});}
});
