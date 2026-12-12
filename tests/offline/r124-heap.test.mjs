import test from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {inspectHeap,endHeaps} from '../../apps/desktop/main/browser-diagnostic-heap.ts'

// Different field order from V8 today to verify that the parser follows the metadata.
function fixture(count){
  return JSON.stringify({
    snapshot:{node_count:count+2,meta:{node_fields:['id','self_size','type','name'],node_types:['number','number',['string','object','native'],'string']}},
    nodes:[1,6,0,0,3,7,2,1,...Array.from({length:count},(_,i)=>[5+i*2,16,1,2]).flat()],
    strings:['private content','<div>private DOM</div>','HeapFixture']
  })
}

function setup(t,attached=true){
  const cdp=new EventEmitter()
  const wc=Object.assign(new EventEmitter(),{isDestroyed:()=>false,debugger:cdp})
  const commands=[]
  cdp.attach=()=>{commands.push('attach');attached=true}
  cdp.isAttached=()=>attached
  cdp.raw=fixture(2)
  cdp.sendCommand=async method=>{
    commands.push(method)
    if(method!=='HeapProfiler.takeHeapSnapshot')return
    await cdp.beforeChunks?.()
    const chunk=(s,session='')=>cdp.emit('message',{},'HeapProfiler.addHeapSnapshotChunk',{chunk:s},session)
    chunk('foreign','nested session')
    chunk(cdp.raw.slice(0,20))
    chunk(cdp.raw.slice(20))
  }
  t.after(()=>wc.emit('destroyed'))
  const get=(op,args={},scope='turn/tab/doc',valid=()=>true)=>inspectHeap(wc,scope,'heap.'+op,args,valid)
  return {wc,cdp,get,commands}
}

test('heap summary counts every node but exposes only bounded JS metadata for objects',async t=>{
  const {cdp,get,commands}=setup(t,false)
  const first=await get('snapshot')
  assert.deepEqual(commands,['attach','HeapProfiler.enable','HeapProfiler.takeHeapSnapshot','HeapProfiler.disable'])
  assert.deepEqual(await get('summary',first),first)
  assert.equal(first.nodeCount,4)
  assert.equal(first.objectCount,2)
  assert.equal(first.selfBytes,45)
  assert.deepEqual(first.classes,[{name:'HeapFixture',count:2,selfBytes:32}])
  const result=await get('query',{id:first.id,query:'fixture'})
  assert.equal(result.count,2)
  assert.equal(result.truncated,false)
  const {object}=await get('object',{id:first.id,objectId:'5'})
  assert.deepEqual(object,{name:'HeapFixture',objectId:'5',selfBytes:16})
  assert.deepEqual(result.objects[0],object)
  await assert.rejects(get('object',{id:first.id,objectId:'3'}))
  assert.doesNotMatch(JSON.stringify({first,result,object}),/private|DOM/)
  cdp.raw=fixture(62)
  const next=await get('snapshot')
  const delta=await get('compare',{id:first.id,otherId:next.id})
  assert.deepEqual(delta.classes,[{name:'HeapFixture',countDelta:60,selfBytesDelta:960}])
  assert.equal(delta.nodeDelta,60)
  assert.equal(delta.objectDelta,60)
  assert.equal(delta.selfBytesDelta,960)
  const large=await get('query',{id:next.id,query:'HeapFixture'})
  assert.equal(large.count,62)
  assert.equal(large.objects.length,24)
  assert.equal(large.truncated,true)
  await get('snapshot')
  await assert.rejects(get('summary',first))
  assert.deepEqual(await get('summary',next),next)
  assert.equal(cdp.listenerCount('message'),0)
})

test('heap cache belongs to one turn, tab, and document, and closes on navigation or end',async t=>{
  const {get,wc,commands}=setup(t)
  const snapshot=await get('snapshot')
  for(const scope of ['other/tab/doc','turn/other/doc','turn/tab/other'])
    await assert.rejects(get('summary',snapshot,scope))
  endHeaps('tur')
  assert.deepEqual(await get('summary',snapshot),snapshot)
  endHeaps('turn')
  await assert.rejects(get('summary',snapshot))
  const next=await get('snapshot')
  wc.emit('did-navigate')
  await assert.rejects(get('summary',next))
  const third=await get('snapshot')
  wc.emit('did-navigate-in-page',{},'/#subframe',false)
  assert.deepEqual(await get('summary',third),third)
  wc.emit('did-navigate-in-page',{},'/#different',true)
  await assert.rejects(get('summary',third))
  assert.equal(wc.listenerCount('destroyed'),0)
  assert.ok(!commands.includes('attach'))
})

test('heap refuses incomplete, excessive, cancelled and concurrent captures without reusing chunks',async t=>{
  const {get,cdp,commands}=setup(t)
  cdp.raw='{"private raw dump"'
  await assert.rejects(get('snapshot'),/структуру/)
  cdp.raw='x'.repeat(16*1024*1024+1)
  await assert.rejects(get('snapshot'),/16 МиБ/)
  cdp.raw=fixture(3)
  let valid=true
  cdp.beforeChunks=()=>{valid=false}
  await assert.rejects(get('snapshot',{},undefined,()=>valid))
  cdp.beforeChunks=()=>endHeaps('turn')
  await assert.rejects(get('snapshot'))
  cdp.beforeChunks=undefined
  const pending=get('snapshot')
  await assert.rejects(get('snapshot'),/создаётся/)
  assert.equal((await pending).objectCount,3)
  assert.equal(commands.filter(cmd=>cmd==='HeapProfiler.disable').length,5)
  assert.equal(cdp.listenerCount('message'),0)
})
