// Reproducible developer microbenchmarks. Not elapsed Electron IPC, rendering, provider or network latency.
import assert from 'node:assert/strict'
import {performance} from 'node:perf_hooks'
import {DatabaseSync} from 'node:sqlite'
import {timeline} from '../apps/desktop/renderer/ui/chat-state.ts'
import {hitTarget} from '../packages/contracts/browser-picker.ts'
import {migrateUsage,usageReport} from '../packages/core/usage.ts'
import {tokenTotal} from '../packages/contracts/insights.ts'

let sink=0
function measure(name,rounds,op){
  const batch=()=>{
    const start=performance.now()
    for(let i=0;i<rounds;i++)sink+=op(i)
    return (performance.now()-start)*1000/rounds
  }
  batch();batch()
  const times=Array.from({length:9},batch).sort((a,b)=>a-b)
  console.log(name,JSON.stringify({rounds,unit:'us/op',min:+times[0].toFixed(3),median:+times[4].toFixed(3),max:+times[8].toFixed(3)}))
}
console.log(process.platform,process.arch,process.version,'2 warmup + 9 measured batches; local synthetic data')
const events=Array.from({length:100},(_,i)=>['running','succeeded'].map((status,j)=>({
  kind:'tool',seq:2*i+j+1,tool:{name:'read',id:'call-'+i,status}
}))).flat()
// Compare the same two lookups as R8 OrderedFeed, not component render time.
function scan(){
  let count=0
  for(const e of events){
    if(events.some(v=>v.kind==='tool'&&v.tool.id===e.tool.id&&v.seq>e.seq))count++
    count+=events.find(v=>v.kind==='tool'&&v.tool.id===e.tool.id&&v.tool.status==='running')?.seq??0
  }
  return count
}
function indexed(){
  const ix=timeline(events.slice()) // fresh array: do not time a cache hit
  let count=0
  for(const e of events){
    if(ix.ends.get(e.tool.id)?.seq>e.seq)count++
    count+=ix.starts.get(e.tool.id)?.seq??0
  }
  return count
}
assert.equal(scan(),indexed())
measure('R8-scan/200-events',150,scan)
measure('R9-fresh-index/200-events',150,indexed)
const targets=Array.from({length:72},(_,i)=>({role:'heading',box:{x:i%8*1200,y:Math.floor(i/8)*1000,width:1180,height:990}}))
measure('R9-local-hit/72-targets',30000,i=>hitTarget(targets,i*41%10000,i*23%10000)+1)
const state={projectId:'p'.repeat(36),conversationId:'c'.repeat(36),activeTabId:'0'.repeat(36),controllingConversationId:null,
  tabs:Array.from({length:12},(_,i)=>({id:String(i).padStart(36,'0'),documentId:String(42+i).padStart(36,'0'),title:'Synthetic page '+i,
    url:'https://example.test/docs/'+i,loading:false,canGoBack:false,canGoForward:false,error:null}))}
const size=Buffer.byteLength(JSON.stringify(state))
console.log('non-layout push+reply: JSON bytes as proxy only, not transport bytes',JSON.stringify({tabs:12,R8:2*size,R9:size+4}))
const db=new DatabaseSync(':memory:')
db.exec('CREATE TABLE turns(id,conversation_id,activity); CREATE TABLE conversations(id,project_id); CREATE TABLE events(turn_id,type);')
migrateUsage(db)
const now=Date.parse('2026-12-11T12:00:00Z')
db.prepare(`WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM s WHERE n<20000)
  INSERT INTO usage_observations(turn,observed,project,model,input,output,cacheRead,cacheWrite)
  SELECT 't'||n,?-(n%30)*86400000,'sample','model/'||(n%100),10,5,3,2 FROM s`).run(now)
const report=()=>usageReport(db,{type:'usage.report',interval:'day',days:30,group:'model',projectId:'sample'},now)
assert.equal(tokenTotal(report().total),400000);assert.equal(report().breakdown.length,50)
measure('R9-query/20000-rows-30-days-100-models',3,()=>tokenTotal(report().total))
db.close();assert.ok(sink>0)
