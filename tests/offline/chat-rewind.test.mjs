import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { chmod, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileRewindAvailable } from '../../packages/core/rewind-directory.js';
import { makeCoreWorkerFixture, until } from './fixtures/core-worker-harness.mjs';

const settings={name:'Local rewind verifier',description:'',avatar:'grid',avatarTone:'dusk',model:'default',thinking:'default',
  instructions:'Only inspect the synthetic fixture.',piTools:['read','edit','write'],mcpTools:[]};
async function setup(t){
  const f=await makeCoreWorkerFixture(t),core=f.start();
  const project=await core.request({type:'project.create',root:f.project});
  await core.request({type:'agent.save',id:'local-rewind-verifier',expectedVersion:0,settings});
  const agent=await core.request({type:'agent.publish',id:'local-rewind-verifier',expectedVersion:1});
  const chat=await core.request({type:'conversation.create',projectId:project.id,agentRevisionId:agent.revisions[0].id});
  const path=join(f.project,'note.txt');await writeFile(path,'original text\n');if(process.platform!=='win32')await chmod(path,0o640);
  return {...f,core,chat,path,conversationId:chat.id};
}
const snap=(f,core=f.core)=>core.request({type:'snapshot',conversationId:f.conversationId});
const prompt=(conversationId,message)=>({type:'turn.send',conversationId,requestId:randomUUID(),message});
async function turn(f,text,core=f.core){
  const sent=prompt(f.conversationId,text),queued=await core.request(sent);
  const completed=await until(async()=>{
    const [item,diagnostics]=await Promise.all([snap(f,core).then(s=>s.turns.find(t=>t.id===queued.id)),core.request({type:'workspace.diagnostics'})]);
    if(item?.status==='failed')throw Error(item.error);
    return item?.status==='succeeded'&&diagnostics.pi.active===0?item:undefined;
  });
  assert.equal(completed.rewindable,true);
  return {message:text,turn:completed,request:sent};
}
async function preview(f,item,core=f.core){
  return core.request({type:'conversation.rewind.preview',conversationId:f.conversationId,turnId:item.turn.id});
}
async function assertRefusal(f,request,match){
  const found=await f.core.request(request);
  assert.equal(found.status,'refused');
  if(match)assert.match(found.message,match);
}
const apply=(f,preview,mode)=>({type:'conversation.rewind.apply',conversationId:f.conversationId,previewId:preview.previewId,
  requestId:randomUUID(),mode});
const write=(text,path='note.txt')=>'fixture-write:'+JSON.stringify({tool:'write',args:{path,content:text}});
const edit=(oldText,newText)=>'fixture-write:'+JSON.stringify({tool:'edit',args:{path:'note.txt',oldText,newText}});

test('real Core and SDK worker perform chat-only rewind, preserve file, hide the exact SDK suffix and refuse old request replay after restart',{timeout:24000},async t=>{
  const f=await setup(t);
  const first=await turn(f,'kept first request');
  const removed=await turn(f,write('new kept file\n'));
  await turn(f,'later discarded chat');
  const pre=await preview(f,removed);
  assert.equal(pre.removedCount,2);
  assert.equal(pre.files.status,await fileRewindAvailable()?'ready':'unsupported');
  const req=apply(f,pre,'chat');const done=await f.core.request(req);
  assert.equal(done.status,'applied');assert.equal(done.event.conversation.id,f.conversationId);
  assert.equal((await snap(f)).conversations.length,1);
  assert.deepEqual((await snap(f)).turns.map(item=>item.id),[first.turn.id]);
  assert.equal(await readFile(f.path,'utf8'),'new kept file\n');
  assert.deepEqual(await f.core.request(req),done);
  await assert.rejects(f.core.request(removed.request),/архив/i);
  await f.core.close();
  const restarted=f.start();
  assert.deepEqual((await snap(f,restarted)).turns.map(item=>item.id),[first.turn.id]);
  await turn(f,'continued after restart',restarted);
  const prompts=(await f.readTrace()).filter(event=>event.kind==='prompt');
  assert.deepEqual(prompts.map(event=>event.input),['kept first request',removed.message,'later discarded chat','continued after restart']);
  assert.deepEqual(prompts.at(-1).prefix,['kept first request'],'next model context does not contain discarded user messages');
  const db=new DatabaseSync(join(f.profile,'state.sqlite'),{readOnly:true});
  try{assert.equal(db.prepare('SELECT count(*) AS n FROM chat_archived_turns').get().n,2);}finally{db.close();}
});

test('one proven file is restored before the selected message; same-file writes compose and rewind to the first turn opens empty context',{timeout:24000},async t=>{
  const f=await setup(t);
  const first=await turn(f,edit('original','first'));
  await turn(f,write('newest text\n'));
  const pre=await preview(f,first);
  if(!await fileRewindAvailable()){
    assert.equal(pre.files.status,'unsupported');await assertRefusal(f,apply(f,pre,'chat_and_files'));
    if(process.env.PIPA_REQUIRE_R5_FILE_REWIND==='1')assert.fail('Required native directory helper unavailable.');
    return;
  }
  assert.deepEqual(pre.files,{status:'ready',path:'note.txt'});
  const request=apply(f,pre,'chat_and_files');
  const done=await f.core.request(request);
  assert.equal(done.status,'applied',JSON.stringify(done));
  assert.equal(done.path,'note.txt');assert.equal(await readFile(f.path,'utf8'),'original text\n');
  const recovery=(await readdir(f.project)).find(name=>name.startsWith('.pi-pa-rewind-'));
  assert.ok(recovery);assert.equal(await readFile(join(f.project,recovery,'original'),'utf8'),'newest text\n');
  assert.deepEqual((await snap(f)).turns,[]);
  await f.core.close();
  const open=f.start();
  await turn(f,'new after empty context',open);
  assert.deepEqual((await f.readTrace()).filter(event=>event.kind==='prompt').at(-1).prefix,[]);
  assert.deepEqual(await open.request(request),done,'retry must not reapply any mutation');
});

test('manual changes after preview and unsupported actions refuse file rewind without hiding the history',{timeout:24000},async t=>{
  const f=await setup(t);
  const selected=await turn(f,write('agent version\n'));
  const pre=await preview(f,selected);
  if(await fileRewindAvailable()){
    assert.equal(pre.files.status,'ready');
    await writeFile(f.path,'manual edit after preview\n');
    const result=await f.core.request(apply(f,pre,'chat_and_files'));
    assert.equal(result.status,'refused');
    assert.equal(await readFile(f.path,'utf8'),'manual edit after preview\n');
    assert.equal((await snap(f)).turns.length,1);
    assert.equal((await preview(f,selected)).files.status,'conflict');
  }
  await turn(f,'fixture-untracked');
  assert.equal((await preview(f,selected)).files.status,'incomplete');
});

test('active turn, stale preview and another scope cannot select a rewind; no approvals replay an old prompt',{timeout:24000},async t=>{
  const f=await setup(t);const first=await turn(f,'initial');
  const pre=await preview(f,first);
  const next=await f.core.request(prompt(f.conversationId,'hold fixture turn'));
  await until(async()=> (await f.readTrace()).some(row=>row.kind==='prompt'&&row.input==='hold fixture turn'));
  await assert.rejects(preview(f,first),/свободном/i);
  await assertRefusal(f,apply(f,pre,'chat'),/свободном/i);
  await f.core.request({type:'turn.abort',conversationId:f.conversationId,turnId:next.id});
  await until(async()=> (await f.core.request({type:'workspace.diagnostics'})).pi.active===0);
  await assertRefusal(f,apply(f,pre,'chat'),/изменилась/i);
  const wrong=await f.core.request({type:'conversation.create',projectId:f.chat.projectId});
  await assert.rejects(f.core.request({type:'conversation.rewind.preview',conversationId:wrong.id,turnId:first.turn.id}),/нет подтверждённой точки/i);
  assert.equal((await snap(f)).turns.length,2);
});

test('after manual replacement by a symbolic file link, rewind does not follow it or hide the transcript',{timeout:24000},async t=>{
  const f=await setup(t);const selected=await turn(f,write('by Pi\n'));
  if(!await fileRewindAvailable())return;
  const pre=await preview(f,selected);assert.equal(pre.files.status,'ready');
  const {unlink}=await import('node:fs/promises');
  const target=join(f.dir,'outside-this-fixture-project.txt');
  await writeFile(target,'untouched elsewhere\n');
  await unlink(f.path);
  try{await symlink(target,f.path,'file');}
  catch(error){if(process.platform==='win32'&&['EPERM','EACCES'].includes(error.code))return;throw error;}
  assert.equal((await f.core.request(apply(f,pre,'chat_and_files'))).status,'refused');
  assert.equal(await readFile(target,'utf8'),'untouched elsewhere\n');
  assert.equal((await snap(f)).turns.length,1);
});

test('restart reconciles a durably journaled publication before the SQL commit, without replaying a tool',{timeout:24000},async t=>{
  const f=await setup(t);const selected=await turn(f,write('the last change\n'));
  if(!await fileRewindAvailable())return;
  await f.core.close();
  const {Store}=await import('../../packages/core/store.js');
  const {createPiRuntime}=await import('../../packages/pi-adapter/src/runtime.js');
  const {planRewindFiles,restoreChatFile}=await import('../../packages/core/chat-rewind-files.js');
  const {fileURLToPath}=await import('node:url');
  const {basename}=await import('node:path');
  const store=new Store(join(f.profile,'state.sqlite'));
  let command;
  try{
    const tail=store.chatRewinds.tail(f.conversationId,selected.turn.id);
    const {plan,proof}=await planRewindFiles(f.project,tail);
    assert.equal(plan.status,'ready');assert.ok(proof);
    const requestId=randomUUID(),previewId=randomUUID();
    command={type:'conversation.rewind.apply',conversationId:f.conversationId,requestId,previewId,mode:'chat_and_files'};
    const job=store.chatRewinds.begin(tail,previewId,requestId,command.mode);
    const sourceDir=join(f.profile,'sessions',f.conversationId),targetDir=join(f.profile,'sessions',job.id);
    const runtime=createPiRuntime({workerPath:fileURLToPath(new URL('../../packages/pi-worker/src/main.ts',import.meta.url)),agentDir:f.agentDir,
      workerExecArgv:['--disable-warning=ExperimentalWarning','--import',new URL('../../scripts/runtime/source-loader.mjs',import.meta.url).href,
        '--import',new URL('./fixtures/sdk-fixture-loader.mjs',import.meta.url).href]});
    const staged=await runtime.rewind({sourceDir,targetDir,cwd:f.project,turnId:selected.turn.id});
    const prefix=staged.file?{file:basename(staged.file),sha256:staged.sha256}:{empty:true};
    const outcome=await restoreChatFile(f.project,job.id,proof,new AbortController().signal,
      file=>store.chatRewinds.move(job,{file,prefix,cwd:f.project,signature:tail.signature}),
      ()=>{throw Error('Deterministically stop immediately before committing history.');});
    assert.equal(outcome.status,'recovery');
    assert.equal(store.chatRewinds.lookup(f.conversationId,requestId).status,'moving');
    assert.equal(await readFile(f.path,'utf8'),'original text\n');
  }finally{store.close();}
  const restarted=f.start();
  await until(async()=> (await snap(f,restarted)).turns.length===0);
  assert.equal((await restarted.request(command)).status,'applied');
  assert.deepEqual((await f.readTrace()).filter(event=>event.kind==='prompt').map(event=>event.input),[selected.message]);
});

test('a concurrent write at the last move boundary keeps the newest manual bytes and an independent recovery copy',{timeout:12000},async t=>{
  const f=await setup(t);const selected=await turn(f,write('by Pi\n'));
  if(!await fileRewindAvailable())return;
  const {Store}=await import('../../packages/core/store.js');
  const {planRewindFiles,restoreChatFile}=await import('../../packages/core/chat-rewind-files.js');
  const {writeFileSync}=await import('node:fs');
  await f.core.close();
  const store=new Store(join(f.profile,'state.sqlite'));
  try{
    const tail=store.chatRewinds.tail(f.conversationId,selected.turn.id);
    const {proof}=await planRewindFiles(f.project,tail);
    assert.ok(proof);
    const id=randomUUID();
    const conflict=await restoreChatFile(f.project,id,proof,new AbortController().signal,
      ()=>writeFileSync(f.path,'latest hand edit\n'),()=>assert.fail('Cannot commit contradictory file state.'));
    assert.equal(conflict.status,'recovery');
    if(process.platform!=='win32')assert.equal(await readFile(f.path,'utf8'),'latest hand edit\n');
    assert.equal(await readFile(join(f.project,...conflict.recoveryPath.split('/')),'utf8'),'latest hand edit\n');
    assert.equal(store.snapshot(f.conversationId).turns.length,1);
  }finally{store.close();}
});

test('renderer neither resurrects archived rows after a stale snapshot nor merges archived mode events',{timeout:12000},async t=>{
  const {initialWorkspace,updateWorkspace}=await import('../../apps/desktop/renderer/workspace-state.js');
  const f=await setup(t);
  const a=await turn(f,'kept');
  const b=await turn(f,'archived');
  await f.core.request({type:'conversation.mode',conversationId:f.conversationId,expectedVersion:0,mode:'ask'});
  const before=await snap(f);
  const staged=await preview(f,b);
  const result=await f.core.request(apply(f,staged,'chat'));
  assert.equal(result.status,'applied');
  let renderer=updateWorkspace(initialWorkspace,{type:'snapshot',snapshot:before});
  renderer=updateWorkspace(renderer,{type:'event',event:result.event});
  renderer=updateWorkspace(renderer,{type:'snapshot',snapshot:before});
  assert.deepEqual(renderer.snapshot.turns.map(t=>t.id),[a.turn.id]);
  assert.deepEqual(renderer.snapshot.modeChanges,[]);
  assert.equal(renderer.snapshot.conversations[0].mode,'ask');
});

test('restored or tampered SQLite journals cannot publish any file without this profile\'s authorization',{timeout:24000},async t=>{
  const f=await setup(t);const selected=await turn(f,write('by Pi\n'));
  await f.core.close();
  const {unlink,mkdir,rename}=await import('node:fs/promises');
  const {Store}=await import('../../packages/core/store.js');
  const {lstat}=await import('node:fs/promises');
  const {revision}=await import('../../packages/pi-adapter/src/rewind-evidence.js');
  const store=new Store(join(f.profile,'state.sqlite'));
  const requestId=randomUUID(),previewId=randomUUID();
  let original;
  try{
    const tail=store.chatRewinds.tail(f.conversationId,selected.turn.id);
    const job=store.chatRewinds.begin(tail,previewId,requestId,'chat_and_files');
    const stage=join(f.project,'.pi-pa-rewind-'+job.id);await mkdir(stage);
    original=join(stage,'original');await rename(f.path,original);
    const version=revision(await lstat(original,{bigint:true}),await readFile(original));
    store.chatRewinds.move(job,{file:{name:'note.txt',original:version,replacement:version},prefix:{empty:true},cwd:f.project,signature:tail.signature});
  }finally{store.close();}
  await unlink(join(f.profile,'.pipa-rewind-authority'));
  const restarted=f.start();
  const flagged=await until(async()=>{
    const state=await snap(f,restarted);return state.conversations[0].rewindRecovery?state:undefined;
  });
  assert.equal(flagged.turns.length,1);
  assert.equal(await readFile(original,'utf8'),'by Pi\n');
  await assert.rejects(readFile(f.path),{code:'ENOENT'});
  await assert.rejects(restarted.request(prompt(f.conversationId,'should remain fenced')));
});

test('R9 old preview cannot cross an agent change and change back, even when the transcript and selected turn are identical',{timeout:16000},async t=>{
  const f=await setup(t),anchor=await turn(f,'keep this chat'),pre=await preview(f,anchor);
  const editAgent=(agentRevisionId,expectedVersion)=>f.core.request({type:'conversation.agent',conversationId:f.conversationId,agentRevisionId,expectedVersion})
  await editAgent(null,0);await editAgent(f.chat.agentRevisionId,1)
  await assertRefusal(f,apply(f,pre,'chat'),/изменилась/i)
  assert.equal((await snap(f)).turns[0].id,anchor.turn.id)
})
test('R9 source receipt changes after preview: refuse before SDK cut, file publication or history archival',{timeout:16000},async t=>{
  const f=await setup(t),anchor=await turn(f,write('new content\n')),pre=await preview(f,anchor)
  const dir=join(f.profile,'sessions',f.conversationId),file=join(dir,(await readdir(dir)).find(n=>n.endsWith('.jsonl')))
  const old=await readFile(file)
  await writeFile(file,Buffer.concat([old,Buffer.from('\n')]))
  await assertRefusal(f,apply(f,pre,'chat'),/истории Pi/i)
  assert.equal((await snap(f)).turns.length,1);assert.equal(await readFile(f.path,'utf8'),'new content\n')
  assert.equal((await f.core.request({type:'logs.read',code:'RV-601',projectId:f.chat.projectId})).entries.length,1)
})
test('R9 checkpoint revocation invalidates an approved file proof; replay preserves the visible history',{timeout:16000},async t=>{
  const f=await setup(t),anchor=await turn(f,write('changed\n')),pre=await preview(f,anchor)
  const db=new DatabaseSync(join(f.profile,'state.sqlite'))
  try{db.prepare("UPDATE chat_turn_boundaries SET files='{}' WHERE turn_id=?").run(anchor.turn.id)}finally{db.close()}
  await assertRefusal(f,apply(f,pre,'chat_and_files'),/изменилась/i)
  assert.equal(await readFile(f.path,'utf8'),'changed\n');assert.equal((await snap(f)).turns.length,1)
})
test('R9 restart between rename and publication refuses to restore a manually replaced recovery copy',{timeout:16000},async t=>{
  if(!await fileRewindAvailable()){t.skip('Directory guard is unavailable');return}
  const f=await setup(t),anchor=await turn(f,write('approved after\n'));await f.core.close()
  const {mkdir,rename}=await import('node:fs/promises')
  const {Store}=await import('../../packages/core/store.js')
  const {planRewindFiles}=await import('../../packages/core/chat-rewind-files.js')
  const store=new Store(join(f.profile,'state.sqlite'))
  let original
  try{
    const tail=store.chatRewinds.tail(f.conversationId,anchor.turn.id),{proof}=await planRewindFiles(f.project,tail)
    const job=store.chatRewinds.begin(tail,randomUUID(),randomUUID(),'chat_and_files')
    const stage=join(f.project,'.pi-pa-rewind-'+job.id);await mkdir(stage)
    original=join(stage,'original')
    store.chatRewinds.move(job,{file:{name:'note.txt',original:proof.current,replacement:proof.earlier},prefix:{empty:true},cwd:f.project,signature:tail.signature})
    await rename(f.path,original);await writeFile(original,'USER CHANGED THE BACKUP\n')
  }finally{store.close()}
  const restarted=f.start()
  const flagged=await until(async()=>{const state=await snap(f,restarted);return state.conversations[0].rewindRecovery?state:undefined})
  assert.equal(flagged.turns.length,1);assert.equal(await readFile(original,'utf8'),'USER CHANGED THE BACKUP\n')
  await assert.rejects(readFile(f.path),{code:'ENOENT'})
  await assert.rejects(restarted.request(prompt(f.conversationId,'no automatic replay')))
})
test('R9 another edit during asynchronous recovery validation keeps user bytes and never commits the SQL suffix',{timeout:16000},async t=>{
  if(!await fileRewindAvailable()){t.skip('Directory guard is unavailable');return}
  const f=await setup(t),anchor=await turn(f,write('latest\n'));await f.core.close()
  const {Store}=await import('../../packages/core/store.js')
  const {planRewindFiles,restoreChatFile,reconcileChatFile}=await import('../../packages/core/chat-rewind-files.js')
  const store=new Store(join(f.profile,'state.sqlite'))
  try{
    const tail=store.chatRewinds.tail(f.conversationId,anchor.turn.id),{proof}=await planRewindFiles(f.project,tail)
    const job=store.chatRewinds.begin(tail,randomUUID(),randomUUID(),'chat_and_files')
    let move,committed=false
    const first=await restoreChatFile(f.project,job.id,proof,new AbortController().signal,intent=>{move=intent},()=>{throw Error('simulated crash')})
    assert.equal(first.status,'recovery')
    const result=await reconcileChatFile(f.project,job.id,move,async verify=>{
      await writeFile(f.path,'HAND EDIT\n');await verify();committed=true
    })
    assert.equal(result.status,'recovery');assert.equal(committed,false)
    assert.equal(await readFile(f.path,'utf8'),'HAND EDIT\n');assert.equal(store.snapshot(f.conversationId).turns.length,1)
  }finally{store.close()}
})
