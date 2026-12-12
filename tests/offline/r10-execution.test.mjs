import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID as uuid} from 'node:crypto'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {ChatActivity} from '../../packages/pi-adapter/src/chat-activity.ts'
import {presentChatFeed} from '../../apps/desktop/renderer/chat-feed.ts'
import {overviewCopy,turnEvidence,visibleEvents} from '../../apps/desktop/renderer/ui/execution-overview.ts'
import {localizedIssue,moveBox,pointerBox} from '../../apps/desktop/renderer/ui/annotation-editor.ts'
import {captureText} from '../../packages/contracts/capture-status.ts'
import {makeCoreWorkerFixture,until} from './fixtures/core-worker-harness.mjs'

const started=seq=>({kind:'thinking',stage:'start',seq})
const ended=seq=>({kind:'thinking',stage:'end',durationMs:742,seq})
const usage=(seq,input=20)=>({kind:'usage',seq,input,output:4,cacheRead:2,cacheWrite:1,reasoning:3})
const text=seq=>({kind:'text',seq,start:0,end:2})
const call=(seq,id='tool-1',status='running')=>({kind:'tool',tool:{id,name:'read',status},seq})
const turn=(feed,status='succeeded')=>({id:'a',conversationId:'c',message:'Request',text:'Hi',status,feed})
test('observed phases close exactly once on finalisation, duplicate tags and late end do not invent duration',()=>{
  const events=[],activity=new ChatActivity(e=>events.push(e))
  activity.noteThinking('end');activity.noteThinking('start');activity.noteThinking('start')
  activity.finish(true);activity.noteThinking('end');activity.finish(false)
  assert.deepEqual(events.map(x=>x.stage),['start','end'])
  assert.ok(Number.isInteger(events[1].durationMs))
})
test('old interrupted snapshots: no hanging start, no private text or internal tokens; live only until the first observable boundary',()=>{
  const active=turn([started(2)],'running')
  assert.equal(turnEvidence(active).live,true)
  for(const status of ['succeeded','cancelled','queued','cancelling','interrupted','failed']){
    const report=turnEvidence({...active,status})
    assert.equal(report.live,false)
    assert.doesNotMatch(overviewCopy(report,'ru').state,/Начато|Обрабатывает/)
  }
  for(const event of [usage(4),text(4),call(4),ended(4),{seq:4,kind:'state',status:'cancelled'}]){
    assert.equal(turnEvidence(turn([started(2),event],'running')).live,false)
  }
  const old=turn([started(1),started(2),text(3),usage(4),usage(5,150)])
  old.activity={thinking:'DO_NOT_RENDER',tools:[]}
  const summary=turnEvidence(old)
  assert.equal(summary.phases.length,1);assert.equal(summary.phases[0].next,'$text')
  assert.deepEqual(summary.meter,{input:150,output:4,cacheRead:2,cacheWrite:1})
  assert.doesNotMatch(JSON.stringify(summary),/DO_NOT_RENDER|reasoning/i)
})
test('one activity anchor per turn before virtualization: 48 phases, replayed seq, cumulative usage and one answer',()=>{
  const feed=[{seq:1,kind:'prompt'}]
  for(let i=0;i<48;i++)feed.push(started(2+i*3),ended(3+i*3),usage(4+i*3,(i+1)*20))
  feed.push(usage(145,960),text(146),{seq:147,kind:'state',status:'succeeded'})
  const result=turn(feed),report=turnEvidence(result)
  assert.equal(report.phases.length,48);assert.equal(report.meter.input,960)
  assert.deepEqual(visibleEvents(result).map(x=>x.kind),['prompt','thinking','text'])
  assert.equal(presentChatFeed([result]).length,1)
  assert.equal(overviewCopy(report,'ru').infoLine,'48 этапов')
  assert.equal(overviewCopy(report,'en').infoLine,'48 phases')
  assert.deepEqual(turnEvidence(turn([...feed].reverse())),report)
})
test('display blocks keep their place around tools and share one cumulative usage overview',()=>{
  const first={...started(2),display:{text:'First step',truncated:false}}
  const next={...started(7),display:{text:'Next step',truncated:false}}
  const item=turn([{seq:1,kind:'prompt'},first,ended(3),usage(4),call(5),call(6,'tool-1','succeeded'),
    next,ended(8),text(9),usage(10,55)])
  assert.deepEqual(visibleEvents(item).map(e=>e.seq),[1,2,4,5,6,7,9])
  assert.equal(turnEvidence(item).meter.input,55)
  assert.equal(turnEvidence(item).phases.length,2)
})
test('a queued prompt, an interleaved mode change, child and tool outcome never move across the collapsed metadata',()=>{
  const a=turn([{seq:1,kind:'prompt'},started(2),call(3),usage(4),ended(6),{seq:8,kind:'child'},call(9,'tool-1','succeeded'),text(10)])
  const b={...turn([{seq:5,kind:'prompt'}],'queued'),id:'b'}
  const result=presentChatFeed([b,a],[{seq:7}])
  assert.deepEqual(result.map(e=>'change' in e?['mode',e.change.seq]:[e.turn.id,...e.feed.map(x=>x.seq)]),
    [['a',1,2,3],['b',5],['mode',7],['a',8,9,10]])
})
test('region editor: reverse pointer drag, keyboard resize and bounds clamping; translated IPC errors require exact codes',()=>{
  const b=pointerBox({x:9000,y:5000},{x:1,y:5})
  assert.deepEqual(b,{x:1,y:5,width:9000,height:4996})
  assert.deepEqual(moveBox(b,10000,-10,false),{...b,x:1000,y:0})
  assert.deepEqual(moveBox(b,20000,-9000,true),{...b,width:9999,height:1})
  assert.equal(localizedIssue(Error("Error invoking remote method 'pipa:browser-pick': Error: "+captureText('BRW-306')),'en'),captureText('BRW-306','en'))
  assert.equal(localizedIssue(Error(captureText('BRW-306')+' PRIVATE'),'ru'),undefined)
})
async function setup(t){
  const f=await makeCoreWorkerFixture(t)
  let core=f.start()
  const project=await core.request({type:'project.create',root:f.project})
  const conversationId=(await core.request({type:'conversation.create',projectId:project.id})).id
  const send=message=>core.request({type:'turn.send',message,conversationId,requestId:uuid()})
  const read=async id=>(await core.request({type:'snapshot',conversationId})).turns.find(x=>x.id===id)
  const wait=(id,pred)=>until(async()=>{const v=await read(id);return v&&pred(v)&&v})
  return {send,read,wait,profile:f.profile,abort:id=>core.request({type:'turn.abort',conversationId,turnId:id}),
    reopen:async()=>{await core.close();core=f.start()}}
}
test('real Core, SQLite and worker with SDK fixture: duplicate tags, tool boundary, omitted end before text and reload',async t=>{
  const f=await setup(t),{id}=await f.send('r10 repeated phase')
  const result=await f.wait(id,t=>t.status==='succeeded')
  const stages=result.feed.filter(x=>x.kind==='thinking')
  assert.deepEqual(stages.map(x=>x.stage),['start','end','start','end','start','end'])
  assert.ok(stages.at(-1).seq<result.feed.find(x=>x.kind==='text').seq)
  assert.equal(result.feed.filter(x=>x.kind==='usage').length,2)
  assert.deepEqual(turnEvidence(result).meter,{input:530,output:32,cacheRead:7,cacheWrite:1})
  assert.equal(turnEvidence(result).tools,1)
  assert.equal(visibleEvents(result).filter(e=>['usage','thinking'].includes(e.kind)).length,1)
  assert.doesNotMatch(JSON.stringify(result),/FIXTURE_PRIVATE_/)
  await f.reopen()
  assert.deepEqual(await f.read(id),result)
  const db=new DatabaseSync(join(f.profile,'state.sqlite'),{readOnly:true})
  try{assert.doesNotMatch(JSON.stringify(db.prepare('SELECT data FROM chat_feed UNION ALL SELECT activity FROM turns').all()),/FIXTURE_PRIVATE_/)}
  finally{db.close()}
})
test('real queue + abort with SDK fixture: phase ends before cancellation, next response gets a new identity',async t=>{
  const f=await setup(t),a=await f.send('r10 interrupted phase')
  const active=await f.wait(a.id,t=>t.feed?.some(x=>x.kind==='thinking'))
  assert.equal(turnEvidence(active).live,true)
  const b=await f.send('a queued reply')
  await f.abort(a.id)
  const stopped=await f.wait(a.id,t=>['cancelled','interrupted'].includes(t.status))
  assert.equal(turnEvidence(stopped).live,false)
  assert.deepEqual(stopped.feed.filter(x=>x.kind==='thinking').map(x=>x.stage),['start','end'])
  const next=await f.wait(b.id,t=>t.status==='succeeded')
  assert.notEqual(stopped.id,next.id);assert.equal(turnEvidence(next).phases.length,0)
  assert.equal(next.text,'Fixture reply')
  await f.reopen()
  assert.equal(turnEvidence(await f.read(a.id)).live,false)
})

test('two adjacent images: the real worker receives a distinct historical subject without requiring a comment or exposing live IDs',async t=>{
  const {AnnotationPicker}=await import('../../apps/desktop/main/annotation-picker.ts')
  const {fixturePng}=await import('./fixtures/browser-capture-png.mjs')
  const {isBrowserAnnotation,isBrowserAnnotationRequest}=await import('../../packages/contracts/browser.ts')
  const {validPick}=await import('../../packages/contracts/browser-picker.ts')
  const {modelBrowserNote}=await import('../../packages/core/browser-subject.ts')
  const f=await makeCoreWorkerFixture(t),core=f.start()
  const project=await core.request({type:'project.create',root:f.project})
  const chat=await core.request({type:'conversation.create',projectId:project.id})
  const owner={id:uuid(),projectId:project.id,conversationId:chat.id,tabId:uuid(),documentId:uuid()}
  const picker=new AnnotationPicker()
  const targets=[{role:'image',box:{x:500,y:500,width:2000,height:2000}},
    {role:'heading',box:{x:500,y:2800,width:3500,height:900}},{role:'image',box:{x:2650,y:500,width:2000,height:2000}}]
  const frame={...owner,kind:'frame',title:'Synthetic gallery',url:'https://example.org/gallery',
    capturedAt:new Date().toISOString(),width:300,height:180,bytes:fixturePng(),targets}
  assert.ok(picker.finish(picker.begin(owner),frame))
  const selection={kind:'element',index:2}
  assert.ok(validPick({...owner,type:'attach',selection,note:''},800))
  const {annotation}=picker.pick(owner,selection,'')
  assert.ok(isBrowserAnnotation(annotation));assert.equal(isBrowserAnnotationRequest(annotation),false)
  assert.equal(isBrowserAnnotation({...annotation,mark:undefined}),false)
  assert.deepEqual(annotation.mark.order,{ordinal:2,total:2})
  assert.equal(isBrowserAnnotation({...annotation,mark:{...annotation.mark,order:{ordinal:3,total:2}}}),false)
  const first=picker.pick(owner,{kind:'element',index:0},'First item').annotation
  assert.match(modelBrowserNote(first).subject,/image 1 of 2/);assert.equal(modelBrowserNote(first).comment,'First item')
  const image={id:owner.id,width:2,height:2,base64:fixturePng().toString('base64')}
  const request={type:'turn.send',message:'Look at this item.',conversationId:chat.id,requestId:uuid(),annotations:[annotation]}
  const sent=await core.request({type:'browser.annotation.send',request,images:[image]})
  await until(async()=> (await core.request({type:'snapshot',conversationId:chat.id})).turns.find(x=>x.id===sent.id)?.status==='succeeded')
  const prompt=(await f.readTrace()).find(row=>row.kind==='prompt').input
  const references=JSON.parse(prompt.split('\n').at(-1))
  assert.equal(references.length,1);assert.match(references[0].subject,/image 2 of 2/)
  assert.equal('comment' in references[0],false);assert.deepEqual(references[0].box,targets[2].box)
  for(const id of Object.values(owner))assert.equal(prompt.includes(id),false)
  assert.doesNotMatch(prompt,/iVBOR|base64|data:image|screenshotId|snapshotId|liveRef/)
  await core.close()
  const again=f.start(),saved=(await again.request({type:'snapshot',conversationId:chat.id})).turns[0].annotations[0]
  assert.deepEqual(modelBrowserNote(saved),references[0])
})
