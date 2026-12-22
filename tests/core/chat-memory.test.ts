import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdirSync,mkdtempSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {DatabaseSync} from 'node:sqlite'
import {join} from 'node:path'
import {test,type TestContext} from 'node:test'
import {Store} from '../../packages/core/store'
import {stage,transcripts} from '../../packages/core/chat-memory-files'
import {isDesktopRequest} from '../../packages/contracts'

const png={width:2,height:2,base64:'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAC0lEQVR4nGNgQAYAAA4AAamRc7EAAAAASUVORK5CYII='}
const idle=()=>false,retire=async()=>true
const history=(...chatIds:string[])=>({mode:'history' as const,chatIds,objectIds:[]})
function fixture(t:TestContext){
  const root=mkdtempSync(join(tmpdir(),'pi-pa-memory-')),file=join(root,'state.sqlite')
  const store=new Store(file),db=new DatabaseSync(file)
  const project=store.project(root,'Test')
  t.after(()=>{db.close();store.close();rmSync(root,{recursive:true,force:true})})
  function session(id:string,cwd=root){
    const folder=join(root,'sessions',id)
    mkdirSync(folder,{recursive:true})
    const path=join(folder,'test.jsonl')
    writeFileSync(path,JSON.stringify({type:'session',id:randomUUID(),cwd})+'\n')
    return path
  }
  function seed(){
    const chat=store.newConversation(project.id)
    const turn=store.enqueue(chat.id,randomUUID(),'hello',[],undefined,[],[],png).turn
    store.state(turn.id,'running');store.intent(turn.id)
    const shot=()=>store.recordBrowserCapture({...png,id:randomUUID(),projectId:project.id,conversationId:chat.id,
      turnId:turn.id,tabId:randomUUID(),documentId:randomUUID(),callKey:randomUUID().replaceAll('-','').repeat(2)}).capture
    return {id:chat.id,turn:turn.id,shot}
  }
  return {root,store,db,project,m:store.memory,session,seed,file}
}

test('storage requests require scoped IDs and a fresh confirmation',()=>{
  const id=randomUUID(),selection=history(id),token=randomUUID()
  assert.ok(isDesktopRequest({type:'memory.clear',selection,token}))
  assert.ok(isDesktopRequest({type:'memory.disk'}))
  for(const candidate of [{type:'memory.clear',selection},{type:'memory.report',extra:true},{type:'memory.vacuum',force:true},
    {type:'memory.disk',conversationId:id},
    {type:'memory.clear',selection,token:'../file'},{type:'memory.preview',selection:history(id,id)},
    {type:'memory.preview',selection:{...selection,objectIds:[id]}}])assert.equal(isDesktopRequest(candidate),false)
})

test('inventory beyond twelve screenshots per turn, token context, stale preview and selective removal with chat isolation',async t=>{
  const {m,seed,store,project}=fixture(t),a=seed(),b=seed()
  const shots=Array.from({length:13},a.shot)
  const disk=m.diskStatus()
  assert.equal(disk.kind,'memory.disk');assert.ok(disk.diskBytes>0)
  assert.equal(disk.lowDisk,disk.freeBytes<512*1024*1024)
  store.recordActivity(a.turn,{kind:'usage',input:800,output:4,cacheRead:0,cacheWrite:0,lastInput:{modelId:'fixture/model',tokens:800}})
  store.state(a.turn,'succeeded')
  const report=await m.report(idle,[{id:'fixture/model',name:'test',thinking:true,contextWindow:1000}])
  const chat=report.chats.find(row=>row.id===a.id)!
  assert.equal(chat.tokens,800);assert.equal(chat.limit,1000)
  assert.equal(chat.objects.length,14)
  assert.equal(report.captures.bytes,13*Buffer.from(png.base64,'base64').length)
  assert.equal(report.captures.count,13)
  assert.equal(m.preview(history(b.id),idle).count,0)
  const selection={mode:'attachments' as const,chatIds:[a.id],objectIds:[a.turn,shots[1].id,b.turn]}
  const first=m.preview(selection,idle)
  assert.equal(first.count,2)
  store.rename('chat',a.id,'after preview')
  assert.equal((await m.clear(selection,first.token,idle,retire)).outcome,'stale')
  assert.deepEqual(store.chatImage(a.id,a.turn),png)
  const plan=m.preview(selection,idle)
  assert.equal((await m.clear(selection,plan.token,idle,retire)).outcome,'applied')
  assert.equal((await m.clear(selection,plan.token,idle,retire)).outcome,'stale')
  assert.deepEqual(store.chatImage(b.id,b.turn),png)
  const saved=store.turn(a.turn)
  assert.equal(saved.message,'hello');assert.equal(saved.activity?.imageRemoved,true)
  assert.ok(saved.feed?.some(e=>e.kind==='capture'&&e.capture.id===shots[1].id&&e.removed))
  assert.equal((await m.report(idle,[])).captures.count,12)
  assert.equal(store.browserCaptures.files({conversationId:a.id,projectId:project.id},shots[1].tabId).length,0)
  store.state(b.turn,'succeeded')
  const fresh=seed();fresh.shot()
  assert.equal((await m.report(idle,[])).captures.count,13)
})

test('captures exceed the former profile count and byte quotas, with accurate totals and manual cleanup',async t=>{
  const {m,store,seed,db}=fixture(t),archived=seed(),live=seed()
  const first=archived.shot()
  store.state(archived.turn,'succeeded')
  // Populate accounting rows in this disposable database without decoding dummy bitmaps.
  const pad=db.prepare(`INSERT INTO browser_captures
    SELECT ?,project_id,conversation_id,turn_id,lower(hex(randomblob(32))),tab_id,document_id,width,height,mime,
      created_at,sha256,zeroblob(?) FROM browser_captures WHERE id=?`)
  db.exec('BEGIN')
  for(let n=1;n<384;n++)pad.run(randomUUID(),68,first.id)
  db.exec('COMMIT')
  assert.equal((await m.report(idle,[])).captures.count,384)
  const next=live.shot()
  assert.equal((await m.report(idle,[])).captures.count,385)
  db.prepare('UPDATE browser_captures SET png=zeroblob(?) WHERE turn_id=? AND id<>?').run(140*1024,archived.turn,first.id)
  const before=(await m.report(idle,[])).captures
  assert.equal(before.bytes,383*140*1024+first.sizeBytes+next.sizeBytes)
  assert.ok(before.bytes>48*1024*1024)
  const extra=live.shot()
  assert.deepEqual((await m.report(idle,[])).captures,{count:386,bytes:before.bytes+extra.sizeBytes})
  const selection={mode:'attachments' as const,chatIds:[archived.id],objectIds:[first.id]}
  assert.equal((await m.clear(selection,m.preview(selection,idle).token,idle,retire)).outcome,'applied')
  assert.deepEqual((await m.report(idle,[])).captures,{count:385,bytes:before.bytes+extra.sizeBytes-first.sizeBytes})
  assert.equal(store.browserCaptures.read(extra).base64,png.base64)
})

test('batch cleanup skips busy chats and never retires a newly active session',async t=>{
  const {m,store,seed}=fixture(t),a=seed(),b=seed()
  store.state(a.turn,'succeeded');store.state(b.turn,'succeeded')
  const selection=history(a.id,b.id)
  const plan=m.preview(selection,idle)
  let busy=false
  const outcome=await m.clear(selection,plan.token,id=>id===b.id&&busy,async id=>{
    assert.equal(id,a.id);busy=true;return true
  })
  assert.equal(outcome.outcome,'stale')
  const running=(id:string)=>id===b.id
  const next=m.preview(selection,running)
  assert.equal((await m.clear(selection,next.token,running,retire)).outcome,'partial')
  assert.deepEqual(store.snapshot(a.id).turns,[])
  assert.equal(store.turn(b.turn).message,'hello')
})

test('unverified transcripts stay intact, database failure restores staged Pi files, vacuum keeps other chats',async t=>{
  const {root,m,session,db,seed,store}=fixture(t),a=seed(),b=seed()
  store.state(a.turn,'succeeded');store.state(b.turn,'succeeded')
  const path=session(a.id,tmpdir()),selection=history(a.id)
  const run=()=>m.clear(selection,m.preview(selection,idle).token,idle,retire)
  assert.equal((await run()).outcome,'failed');assert.ok(existsSync(path))
  session(a.id,root)
  const before=readFileSync(path)
  db.exec("CREATE TRIGGER refused BEFORE DELETE ON turns BEGIN SELECT RAISE(ABORT,'disk error'); END")
  assert.equal((await run()).outcome,'failed')
  assert.deepEqual(readFileSync(path),before)
  assert.equal(store.turn(a.turn).message,'hello')
  db.exec('DROP TRIGGER refused')
  assert.equal((await run()).outcome,'applied')
  assert.equal(existsSync(path),false)
  assert.equal(m.vacuum().outcome,'applied')
  assert.deepEqual(store.chatImage(b.id,b.turn),png)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
  const other=session(b.id)
  writeFileSync(join(root,'sessions',b.id,'unknown.jsonl'),'foreign')
  assert.equal(m.preview(history(b.id),idle).count,0)
  assert.ok(existsSync(other))
})

test('startup reconciles interrupted file staging using the SQLite commit marker',t=>{
  const {seed,store,session,root,db,file}=fixture(t),a=seed(),b=seed()
  store.state(a.turn,'succeeded');store.state(b.turn,'succeeded')
  const restore=session(a.id),finish=session(b.id)
  stage(db,root,a.id,transcripts(root,[a.id]))
  const seq=stage(db,root,b.id,transcripts(root,[b.id]))!
  db.prepare("UPDATE events SET type='conversation.memory_committed' WHERE seq=?").run(seq)
  assert.ok(!existsSync(restore)&&!existsSync(finish))
  const reopened=new Store(file)
  try{
    assert.ok(existsSync(restore));assert.ok(!existsSync(finish))
    assert.equal(reopened.memory.unresolved(a.id),false)
    assert.equal(reopened.memory.unresolved(b.id),false)
  }finally{reopened.close()}
})

test('legacy hidden chats return pinned, deletion clears their history and survives restart',async t=>{
  const {store,db,project,seed,file,session}=fixture(t)
  const {id,turn}=seed()
  store.state(turn,'succeeded')
  const transcript=session(id)
  db.exec('ALTER TABLE workspace_shelf RENAME COLUMN deleted TO archived; PRAGMA user_version=45;')
  db.prepare("INSERT OR REPLACE INTO workspace_shelf(kind,id,project_id,pinned,archived) VALUES('chat',?,?,1,1)").run(id,project.id)
  const migrated=new Store(file)
  try {
    assert.ok(migrated.shelf.list().entries.some(e=>e.id===id&&e.pinned))
    assert.ok(migrated.snapshot().turns.some(t=>t.id===turn))
    const selection={mode:'delete-chat' as const,chatIds:[id],objectIds:[]}
    assert.ok(isDesktopRequest({type:'memory.preview',selection}))
    assert.equal(isDesktopRequest({type:'memory.preview',selection:{...selection,chatIds:[id,randomUUID()]}}),false)
    const token=migrated.memory.preview(selection,()=>false).token
    const result=await migrated.memory.clear(selection,token,()=>false,async()=>true)
    assert.equal(result.outcome,'applied')
    assert.equal(existsSync(transcript),false)
    assert.equal(db.prepare('SELECT id FROM turns WHERE id=?').get(turn),undefined)
    assert.equal((await migrated.memory.clear(selection,token,()=>false,async()=>true)).outcome,'stale')
  }finally{migrated.close()}
  const reopened=new Store(file)
  try{
    assert.ok(!reopened.snapshot().conversations.some(c=>c.id===id))
    assert.ok(reopened.shelf.deleted(id))
  }finally{reopened.close()}
})
