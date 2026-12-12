import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,readFileSync,rmSync,readdirSync,statSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {Core} from '../../packages/core/core.ts'
import {Store} from '../../packages/core/store.ts'
import {usageReport} from '../../packages/core/usage.ts'
import {SupportLog} from '../../packages/core/support-log.ts'
import {isDesktopRequest} from '../../packages/contracts/index.ts'
import {tokenTotal} from '../../packages/contracts/insights.ts'
import {buildPiPaContext,readWorkspaceContext,encodeWorkspaceContext} from '../../packages/pi-adapter/src/workspace-context.ts'
function root(t){const dir=mkdtempSync(join(tmpdir(),'Pi Pa R9 insights '));t.after(()=>rmSync(dir,{recursive:true,force:true}));return dir}
const query={type:'usage.report',group:'model',interval:'day',days:7}
const counters=(n,model='sdk/a')=>({kind:'usage',input:12*n,output:7*n,reasoning:5*n,cacheRead:29*n,cacheWrite:2*n,...(model?{lastInput:{modelId:model,tokens:2}}:{})})
const total={input:24,output:14,cacheRead:58,cacheWrite:4}
const agent={name:'Validator',description:'',avatar:'grid',avatarTone:'iris',model:'default',thinking:'default',instructions:'Check.',piTools:['read'],mcpTools:[]}

test('R9 usage: cumulative deltas, cache dimensions, duplicate and backwards watermark, unknown model and UTC week boundaries',t=>{
  const path=join(root(t),'state.sqlite'),s=new Store(path)
  const a=s.project('A','A'),b=s.project('B','B'),c=s.newConversation(a.id),other=s.newConversation(b.id)
  const {turn}=s.enqueue(c.id,randomUUID(),'A')
  s.recordActivity(turn.id,counters(1))
  assert.equal(s.recordActivity(turn.id,counters(1)),undefined)
  s.recordActivity(turn.id,counters(2,'sdk/b'))
  assert.equal(s.recordActivity(turn.id,counters(1,'sdk/c')),undefined)
  assert.equal(s.recordActivity(turn.id,{...counters(3),output:-1}),undefined)
  assert.equal(s.turn(turn.id).activity.usage.input,24)
  const alt=s.enqueue(other.id,randomUUID(),'B').turn
  s.recordActivity(alt.id,counters(1,null))
  assert.deepEqual(s.usageReport({...query,projectId:a.id}).total,total)
  assert.equal(tokenTotal(s.usageReport(query).total),150)
  assert.equal(s.usageReport(query).breakdown.find(x=>x.key===null).cacheRead,29)
  s.close()
  const db=new DatabaseSync(path)
  try{
    const now=Date.parse('2026-12-14T00:00:00Z')
    db.prepare("UPDATE usage_observations SET observed=? WHERE model='sdk/a'").run(now-1)
    db.prepare("UPDATE usage_observations SET observed=? WHERE model='sdk/b'").run(now)
    const weeks=usageReport(db,{...query,projectId:a.id,interval:'week'},now)
    assert.deepEqual(weeks.timeline.map(p=>[p.date,tokenTotal(p)]),[['2026-12-07',50],['2026-12-14',50]])
    assert.deepEqual(weeks.breakdown.map(x=>[x.key,tokenTotal(x)]),[['sdk/a',50],['sdk/b',50]])
    assert.deepEqual(weeks.total,total)
  }finally{db.close()}
})
test('R9 v36 upgrade: an imported copy is not billed; no historical clock or model is fabricated',t=>{
  const path=join(root(t),'state.sqlite'),s=new Store(path),p=s.project('A','A')
  const ids=[1,2].map(i=>s.enqueue(s.newConversation(p.id).id,randomUUID(),String(i)).turn.id)
  for(const id of ids)s.recordActivity(id,counters(2));s.close()
  const db=new DatabaseSync(path)
  db.prepare("INSERT INTO events(turn_id,type,data) VALUES(?,'turn.history_imported','{}')").run(ids[1])
  db.exec('DROP TABLE usage_observations;PRAGMA user_version=36');db.close()
  for(let i=0;i<2;i++){
    const opened=new Store(path),report=opened.usageReport(query)
    assert.deepEqual(report.undated,total);assert.equal(tokenTotal(report.total),0);assert.equal(report.breakdown.length,0)
    opened.close()
  }
})
test('R9 Core managed step: SDK observation is attributed once to model, agent, workflow and run; browser failure projects only a code', {timeout:6000},async t=>{
  const dir=root(t),project=join(dir,'workspace');mkdirSync(project)
  const finished=Promise.withResolvers()
  const core=new Core(join(dir,'profile'),async()=>({
    async prompt(_text,delta,activity){activity(counters(2));activity(counters(2))
      activity({kind:'tool',name:'browser_snapshot',id:'fake-id',status:'failed',raw:'NEVER_STORE'})
      delta('ok');return {status:'succeeded'}},async close(){},async abort(){}
  }),event=>{if(event.turn?.status==='succeeded')finished.resolve()})
  try{
    const p=await core.handle({type:'project.create',root:project}),agentId=randomUUID(),id=randomUUID()
    await core.handle({type:'agent.save',id:agentId,expectedVersion:0,settings:agent})
    const rev=(await core.handle({type:'agent.publish',id:agentId,expectedVersion:1})).revisions[0]
    const graph={name:'Review',nodes:['start','agent','end'].map((kind,x)=>({kind,id:kind,label:kind,position:{x,y:1},detail:kind==='agent'?'Check.':'',...(kind==='agent'?{agentRevisionId:rev.id,resultFormat:'text'}:{})})),
      edges:[{id:'a',source:'start',target:'agent',branch:'next'},{id:'b',source:'agent',target:'end',branch:'next'}]}
    await core.handle({type:'workflow.save',id,expectedVersion:0,graph})
    const revision=(await core.handle({type:'workflow.publish',id,expectedVersion:1})).revisions[0]
    const run=await core.handle({type:'workflow.run.start',projectId:p.id,revisionId:revision.id,requestId:randomUUID(),input:'test'})
    await finished.promise
    for(const [group,key,name] of [['model','sdk/a','sdk/a'],['agent',agentId,'Validator'],['workflow',id,'Review'],['run',run.id,'Review']]){
      const report=await core.handle({...query,projectId:p.id,group})
      assert.deepEqual(report.breakdown,[{key,name,...total}]);assert.deepEqual(report.total,total)
    }
    const log=await core.handle({type:'logs.read',projectId:p.id})
    assert.deepEqual(log.entries.map(e=>e.code),['BRW-301'])
    assert.doesNotMatch(JSON.stringify(log),/NEVER_STORE|fake-id/)
  }finally{await core.close()}
})
test('Diagnostics upgrade old profiles and correlate browser failures without storing raw IDs or custom names',t=>{
  const dir=root(t),path=join(dir,'diagnostics.sqlite'),db=new DatabaseSync(path)
  db.exec("CREATE TABLE diagnostic(seq INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,project TEXT NOT NULL,code TEXT NOT NULL) STRICT;INSERT INTO diagnostic VALUES(1,1,'','BRW-309')")
  db.close()
  const log=new SupportLog(dir),turnId='PRIVATE_TURN'
  log.record('BRW-322','PRIVATE_PROJECT',{turnId,tool:'browser_screenshot'})
  log.record('BRW-323','PRIVATE_PROJECT',{turnId,tool:'PRIVATE_TOOL'})
  log.close()
  const again=new SupportLog(dir)
  const [a,b,c]=again.read({type:'logs.read'}).entries
  again.close()
  assert.equal(a.tool,undefined)
  assert.match(a.trace,/^[0-9a-f]{12}$/)
  assert.equal(a.trace,b.trace)
  assert.equal(b.tool,'browser_screenshot')
  assert.deepEqual(c,{seq:1,at:1,code:'BRW-309'})
  assert.ok(!readFileSync(path).includes('PRIVATE_'))
})
test('R9 logs: capped physical database, real eviction, paging after reopen, project scoping and fail-soft I/O',t=>{
  const dir=root(t),log=new SupportLog(dir,121),secret='NEVER_STORE'
  for(let i=0;i<520;i++)log.record(i%2?'BRW-303':'WF-401',i%2?secret:'other')
  log.record(secret,secret);const page=log.read({type:'logs.read'},50_000)
  assert.equal(page.entries.length,100);assert.equal(page.more,true);assert.equal(page.entries[0].seq,520)
  const older=log.read({type:'logs.read',before:page.entries.at(-1).seq})
  assert.ok(older.entries.length<=21&&older.entries.length>0);assert.equal(older.more,false)
  assert.equal(older.entries[0].seq,420)
  assert.deepEqual(log.recent(secret),['BRW-303']);assert.deepEqual(log.recent('other'),['WF-401'])
  assert.deepEqual(log.read({type:'logs.read',projectId:secret,code:'WF-401'}).entries,[])
  assert.ok(page.bytes<=page.capacity&&page.capacity*2<500_000_000);log.close()
  const reopened=new SupportLog(dir)
  assert.deepEqual(reopened.recent(secret),['BRW-303']);reopened.close()
  assert.ok(readdirSync(dir).reduce((n,s)=>n+statSync(join(dir,s)).size,0)<500_000_000)
  assert.ok(!readFileSync(join(dir,'diagnostics.sqlite')).includes(secret))
  const unavailable=join(dir,'not-a-directory');writeFileSync(unavailable,'x')
  const bad=new SupportLog(unavailable);bad.record('APP-001');assert.equal(bad.read({type:'logs.read'}).degraded,true);bad.close()
})
test('R9 permissions: only fixed codes in bounded Pi summaries, no raw fields, no empty grant or delegated visibility',()=>{
  const input={mode:'work',scope:'chat',tools:['read'],diagnostics:['BRW-303','PI-102','PI-102','</pi_pa>','/tmp/private','__proto__']}
  const raw=encodeWorkspaceContext(input)
  assert.deepEqual(readWorkspaceContext(raw).diagnostics,['BRW-303','PI-102'])
  assert.match(buildPiPaContext(readWorkspaceContext(raw)),/BRW-303, PI-102/)
  assert.doesNotMatch(raw,/private|pi_pa|__proto__/)
  assert.doesNotMatch(buildPiPaContext({...input,tools:[]}),/BRW-303/)
  assert.doesNotMatch(buildPiPaContext({...input,scope:'subagent'}),/BRW-303/)
  for(const bad of [{...query,days:Infinity},{...query,offset:-1},{...query,group:'DROP TABLE'},{...query,raw:'path'},{type:'logs.read',code:'toString'},{type:'logs.read',before:0},{type:'main.fault',code:'APP-002'}])assert.equal(isDesktopRequest(bad),false)
  assert.ok(isDesktopRequest(query)&&isDesktopRequest({type:'logs.read',code:'BRW-301'}))
})
test('R9 usage: new turn starts its own watermark, same-turn reset after restart cannot double bill; 51 models page without drift',t=>{
  const path=join(root(t),'watermark.sqlite')
  let store=new Store(path)
  const project=store.project('A','A'),chat=store.newConversation(project.id)
  const send=()=>store.enqueue(chat.id,randomUUID(),'Test').turn
  const first=send();store.recordActivity(first.id,counters(2,'sdk/a'));store.close()
  store=new Store(path)
  try{
    assert.equal(store.recordActivity(first.id,counters(0,'sdk/a')),undefined)
    assert.equal(store.recordActivity(first.id,counters(1,'sdk/a')),undefined)
    for(let i=0;i<50;i++)store.recordActivity(send().id,counters(1,'sdk/t'+String(i).padStart(2,'0')))
    const one=store.usageReport(query),two=store.usageReport({...query,offset:50})
    assert.equal(one.breakdown.length,50);assert.equal(one.more,true)
    assert.equal(two.breakdown.length,1);assert.equal(two.more,false)
    assert.equal(new Set([...one.breakdown,...two.breakdown].map(x=>x.key)).size,51)
    assert.deepEqual(one.total,two.total)
    assert.deepEqual(one.total,{input:624,output:364,cacheRead:1508,cacheWrite:104})
    assert.equal(tokenTotal(one.total),2600)
  }finally{store.close()}
})

test('R9 real Core and SDK worker refresh recent project diagnostics on a warm turn, never the page text or another project',async t=>{
  const {makeCoreWorkerFixture,until}=await import('./fixtures/core-worker-harness.mjs')
  const f=await makeCoreWorkerFixture(t),core=f.start()
  const project=await core.request({type:'project.create',root:f.project})
  await core.request({type:'agent.save',id:'r9-local-agent',expectedVersion:0,settings:agent})
  const a=await core.request({type:'agent.publish',id:'r9-local-agent',expectedVersion:1})
  const chat=await core.request({type:'conversation.create',projectId:project.id,agentRevisionId:a.revisions[0].id})
  async function turn(message){
    const sent=await core.request({type:'turn.send',requestId:randomUUID(),conversationId:chat.id,message})
    await until(async()=> (await core.request({type:'snapshot',conversationId:chat.id})).turns.find(x=>x.id===sent.id)?.status==='succeeded')
    return (await f.readTrace()).filter(x=>x.kind==='prompt').at(-1)
  }
  const before=await turn('first')
  assert.doesNotMatch(before.section,/BRW-/)
  await core.reportFault('BRW-304','another');await core.reportFault('BRW-303',project.id);await core.reportFault('SECRET',project.id)
  const after=await turn('second')
  assert.equal(after.input,'second');assert.match(after.section,/BRW-303/);assert.match(after.section,/Страница не загрузилась/)
  assert.doesNotMatch(after.section,/BRW-304|SECRET|another/);assert.ok(Buffer.byteLength(after.section)<=1024)
  const page=await core.request({type:'logs.read',projectId:project.id})
  assert.deepEqual(page.entries.map(x=>x.code),['BRW-303'])
})
