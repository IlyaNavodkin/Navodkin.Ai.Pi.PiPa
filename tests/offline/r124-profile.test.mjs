import {test} from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {Session} from 'node:inspector/promises'
import {runInNewContext} from 'node:vm'
import {randomUUID} from 'node:crypto'
import {inspectProfile,endProfiles} from '../../apps/desktop/main/browser-diagnostic-profile.ts'

function fixture(t){
  const wc=new EventEmitter(),turn=randomUUID(),scope=turn+'/tab/doc'
  const commands=[]
  const cdp=wc.debugger=new EventEmitter()
  cdp.isAttached=()=>true
  cdp.sendCommand=async method=>{commands.push(method);return {}}
  wc.isDestroyed=()=>false
  const op=(name,id,valid=()=>true)=>inspectProfile(wc,scope,name,id,valid)
  t.after(()=>endProfiles(turn))
  return {wc,turn,scope,commands,cdp,op}
}

test('real in-process V8 CPU profile returns named aggregates and a bounded summary',async t=>{
  const {wc,turn,scope,op,cdp,commands}=fixture(t)
  const session=new Session()
  session.connect()
  t.after(()=>session.disconnect())
  cdp.sendCommand=method=>{commands.push(method);return session.post(method)}
  const start=await op('cpu.start')
  assert.equal(start.outcome,'applied')
  assert.equal((await op('cpu.start')).outcome,'rejected')
  assert.equal((await op('cpu.analyze',start.id)).reason,'stop_first')
  assert.equal((await inspectProfile(wc,scope+'2','cpu.stop',start.id,()=>true)).outcome,'rejected')
  function fixtureWork(){
    let result=1
    const until=Date.now()+140
    while(Date.now()<until)for(let i=1;i<20000;i++)result=(result*16807)%2147483647
    return result
  }
  assert.ok(fixtureWork()>0)
  assert.equal((await op('cpu.stop',start.id)).outcome,'applied')
  assert.equal((await op('cpu.stop',start.id)).outcome,'rejected')
  const summary=await op('cpu.analyze',start.id)
  assert.ok(summary.durationMs>0&&summary.samples>0)
  assert.ok(summary.functions.some(f=>f.name==='fixtureWork'&&f.samples>0))
  assert.ok(Buffer.byteLength(JSON.stringify(summary))<24576)
  assert.doesNotMatch(JSON.stringify(summary),/r124-profile|file:\/\//)
  assert.deepEqual(commands,['Profiler.enable','Profiler.start','Profiler.stop','Profiler.disable'])
  endProfiles(turn)
  assert.equal((await op('cpu.analyze',start.id)).outcome,'rejected')
  assert.equal(wc.listenerCount('did-start-navigation'),0)
  assert.equal(cdp.listenerCount('detach'),0)
})

test('main-frame pushState releases a recording for the next document',async t=>{
  const {wc,op,scope}=fixture(t)
  const start=await op('cpu.start')
  wc.emit('did-navigate-in-page',{},'about:blank',false)
  assert.equal((await op('cpu.start')).outcome,'rejected')
  wc.emit('did-navigate-in-page',{},'about:blank',true)
  assert.equal((await op('cpu.stop',start.id)).outcome,'rejected')
  assert.equal((await inspectProfile(wc,scope+'2','cpu.start',undefined,()=>true)).outcome,'applied')
})

test('isolated trace drains buffered entries, limits output and keeps slow tasks',async t=>{
  const {wc,op}=fixture(t)
  let observer,now=100
  class PerformanceObserver{
    static supportedEntryTypes=['longtask','measure','paint','layout-shift']
    constructor(callback){observer=this;this.callback=callback}
    observe({entryTypes}){this.types=entryTypes}
    takeRecords(){return [{entryType:'longtask',startTime:202,duration:190,name:'self'}]}
    disconnect(){this.disconnected=true}
  }
  const realm={PerformanceObserver,performance:{now:()=>now},setTimeout,clearTimeout}
  wc.executeJavaScriptInIsolatedWorld=async(world,[{code}])=>{
    assert.equal(world,1002)
    return runInNewContext(code,realm)
  }
  const start=await op('trace.start')
  assert.equal(start.outcome,'applied')
  const report=entries=>observer.callback({getEntries:()=>entries})
  const entries=Array.from({length:300},(_,i)=>({entryType:'measure',startTime:100+i/10,duration:.1,name:'fast'}))
  report([...entries,
    {entryType:'longtask',startTime:50,duration:730,name:'previous'},
    {entryType:'measure',startTime:105,duration:85,name:'testWork'},
    {entryType:'measure',startTime:110,duration:75,name:'https://test/?private=value'},
    {entryType:'layout-shift',startTime:115,duration:0,value:.2,hadRecentInput:false},
    {entryType:'layout-shift',startTime:130,duration:0,value:.1,hadRecentInput:true}])
  now=400
  const stop=await op('trace.stop',start.id)
  assert.equal(stop.outcome,'applied')
  assert.equal(observer.disconnected,true)
  assert.equal(realm.__piTrace,undefined)
  const summary=await op('trace.analyze',start.id)
  assert.equal(summary.durationMs,300)
  assert.equal(summary.longTasks,1)
  assert.equal(summary.blockingMs,140)
  assert.equal(summary.longestTaskMs,190)
  assert.equal(summary.layoutShiftScore,.2)
  assert.equal(summary.truncated,true)
  assert.equal(summary.events.length,48)
  assert.ok(summary.events.some(e=>e.name==='testWork'))
  assert.doesNotMatch(JSON.stringify(summary),/private/)
  assert.ok(Buffer.byteLength(JSON.stringify(summary))<24576)
})

test('navigation and debugger detach invalidate a recording without stopping a replacement session',async t=>{
  const {wc,cdp,commands,op}=fixture(t)
  assert.equal((await op('cpu.start',undefined,()=>false)).outcome,'rejected')
  assert.deepEqual(commands,[])
  const first=await op('cpu.start')
  wc.emit('did-start-navigation',{isMainFrame:false})
  assert.equal((await op('cpu.analyze',first.id)).reason,'stop_first')
  wc.emit('did-start-navigation',{isMainFrame:true})
  assert.equal((await op('cpu.stop',first.id)).reason,'stale_recording')
  const second=await op('cpu.start')
  cdp.isAttached=()=>false
  cdp.emit('detach')
  assert.equal((await op('cpu.stop',second.id)).reason,'stale_recording')
  assert.deepEqual(commands,['Profiler.enable','Profiler.start','Profiler.disable','Profiler.enable','Profiler.start'])
})

test('cancelled dispatch and lost stop response are unknown and never retried',async t=>{
  const {op,commands,cdp}=fixture(t)
  let current=true
  cdp.sendCommand=async method=>{
    commands.push(method)
    if(method==='Profiler.start')current=false
    if(method==='Profiler.stop')throw Error('private')
  }
  assert.equal((await op('cpu.start',undefined,()=>current)).outcome,'unknown')
  const {id}=await op('cpu.start')
  assert.deepEqual(await op('cpu.stop',id),{outcome:'unknown',reason:'profile_interrupted'})
  assert.equal((await op('cpu.stop',id)).outcome,'rejected')
  assert.equal(commands.filter(method=>method==='Profiler.stop').length,1)
})
