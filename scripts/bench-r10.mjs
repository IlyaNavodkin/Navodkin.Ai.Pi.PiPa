/** Synthetic CPU-only measurements, not paint/IPC/Electron or provider latency. */
import assert from 'node:assert/strict'
import {performance} from 'node:perf_hooks'
import {groupNeighbors} from '../apps/desktop/renderer/ui/chat-state.ts'
import {turnEvidence,visibleEvents} from '../apps/desktop/renderer/ui/execution-overview.ts'
import {redactBitmap} from '../apps/desktop/main/browser-protection.ts'
const samples=fn=>{
  const times=[]
  for(let i=0;i<130;i++){
    const start=performance.now();fn()
    if(i>=10)times.push(performance.now()-start)
  }
  times.sort((a,b)=>a-b)
  return {runs:times.length,p50ms:+times[59].toFixed(4),p95ms:+times[113].toFixed(4)}
}
const feed=[]
for(let i=0;i<48;i++){
  feed.push({kind:'thinking',stage:'start',seq:3*i+1},{kind:'thinking',stage:'end',durationMs:120,seq:3*i+2},
    {kind:'usage',seq:3*i+3,input:25*(i+1),output:i+1,cacheRead:0,cacheWrite:0})
}
const turn={feed,status:'succeeded',text:'Hi'}
const grouped=visibleEvents(turn).length
const grid=samples(()=>{
  const fresh={...turn,feed:feed.slice()}
  assert.equal(visibleEvents(fresh).length,1)
  assert.equal(turnEvidence(fresh).meter.input,1200)
})
const frame={width:1200,height:900}
const rgba=Buffer.alloc(frame.width*frame.height*4,223),mask={x:6500,y:500,width:3000,height:3700}
const maskCpu=samples(()=>{const data=redactBitmap(rgba,frame,[mask]);assert.equal(data[(300*1200+800)*4],92)})
console.log(JSON.stringify({node:process.version,platform:process.platform,rawMetadata:feed.length,R9_neighborRows:feed.length-groupNeighbors(feed).merged.size,R10_rows:grouped,
  projection:grid,oneMask1200x900:maskCpu,excludes:'rendering, IPC, capture, PNG, database, network'},null,2))
