// V8's serializer declares field offsets in snapshot.meta. Never expose the string or edge tables.
// https://github.com/v8/v8/blob/main/src/profiler/heap-snapshot-generator.cc
// https://chromedevtools.github.io/devtools-protocol/tot/HeapProfiler/
import {randomUUID} from 'node:crypto'
import type {WebContents} from 'electron'

const maxBytes=16*1024*1024
const maxClasses=4096
const sampleLimit=24
const stale=()=>new Error('Снимок памяти недоступен для этого документа и хода.')
const invalid=()=>new Error('Не удалось прочитать структуру снимка памяти V8.')
type Instance={objectId:string;name:string;selfBytes:number}
type Group={name:string;count:number;selfBytes:number;objects:Instance[]}
type Heap={id:string;nodeCount:number;selfBytes:number;objectCount:number;groups:Map<string,Group>}
type Cache={scope:string;heaps:Heap[];clear:()=>void}
const cache=new Map<WebContents,Cache>()
const busy=new WeakSet<WebContents>()

export function endHeaps(turnId:string){
  for(const entry of cache.values())if(entry.scope.startsWith(turnId+'/'))entry.clear()
}

function openCache(wc:WebContents,scope:string):Cache{
  const prior=cache.get(wc)
  if(prior?.scope===scope)return prior
  prior?.clear()
  function inPage(_event:unknown,_url:string,main:boolean){if(main)clear()}
  function clear(){
    clearTimeout(timer)
    wc.off('destroyed',clear)
    wc.off('did-navigate',clear)
    wc.off('did-navigate-in-page',inPage)
    wc.off('render-process-gone',clear)
    cache.delete(wc)
  }
  const timer=setTimeout(clear,300_000).unref()
  wc.once('destroyed',clear)
  wc.once('did-navigate',clear)
  wc.on('did-navigate-in-page',inPage)
  wc.once('render-process-gone',clear)
  const entry={scope,heaps:[],clear}
  cache.set(wc,entry)
  return entry
}

function summarize(raw:string):Heap{
  let data
  try{data=JSON.parse(raw)}catch{throw invalid()}
  const {snapshot,nodes,strings}=data??{}
  const fields=snapshot?.meta?.node_fields
  if(!Array.isArray(fields)||!Array.isArray(nodes)||!Array.isArray(strings)||!Number.isSafeInteger(snapshot.node_count)||
     !nodes.length||nodes.length!==snapshot.node_count*fields.length)throw invalid()
  const type=fields.indexOf('type'),name=fields.indexOf('name'),id=fields.indexOf('id'),size=fields.indexOf('self_size')
  const types=snapshot.meta.node_types?.[type]
  if(Math.min(type,name,id,size)<0||!Array.isArray(types)||!types.includes('object'))throw invalid()
  const result:Heap={id:randomUUID(),nodeCount:snapshot.node_count,selfBytes:0,objectCount:0,groups:new Map()}
  for(let i=0;i<nodes.length;i+=fields.length){
    const selfBytes=nodes[i+size]
    if(!Number.isSafeInteger(selfBytes)||selfBytes<0)throw invalid()
    result.selfBytes+=selfBytes
    // Count strings, code, native DOM nodes, etc. only in the all-node totals.
    if(types[nodes[i+type]]!=='object')continue
    const label=strings[nodes[i+name]],objectId=nodes[i+id]
    if(typeof label!=='string'||!Number.isSafeInteger(objectId)||objectId<0)throw invalid()
    const key=/^[A-Za-z_$][\w$]{0,79}$/.test(label)?label:'(other)'
    let group=result.groups.get(key)
    if(!group){
      if(result.groups.size>=maxClasses)throw Error('Слишком много классов в снимке памяти.')
      group={name:key,count:0,selfBytes:0,objects:[]}
      result.groups.set(key,group)
    }
    group.count++
    group.selfBytes+=selfBytes
    result.objectCount++
    if(group.objects.length<sampleLimit)group.objects.push({name:key,objectId:String(objectId),selfBytes})
  }
  return result
}

// Share the Electron debugger with viewport emulation and CPU profiling. Only manage the heap domain.
async function capture(wc:WebContents,valid:()=>boolean):Promise<Heap>{
  const cdp=wc.debugger
  if(!cdp.isAttached())cdp.attach()
  const chunks:string[]=[]
  let bytes=0,stopped=false
  const receive=(_:unknown,method:string,params:{chunk?:string},sessionId?:string)=>{
    if(sessionId||method!=='HeapProfiler.addHeapSnapshotChunk'||stopped)return
    if(typeof params?.chunk!=='string'||!valid()){stopped=true;chunks.length=0;return}
    bytes+=Buffer.byteLength(params.chunk)
    if(bytes>maxBytes){stopped=true;chunks.length=0;return}
    chunks.push(params.chunk)
  }
  cdp.on('message',receive)
  let timer:NodeJS.Timeout|undefined
  const deadline=new Promise<never>((_,reject)=>{
    timer=setTimeout(()=>reject(Error('Истекло время получения снимка памяти.')),6000)
  })
  const job=async()=>{
    try{
      await cdp.sendCommand('HeapProfiler.enable')
      if(stopped||!valid())throw stale()
      await cdp.sendCommand('HeapProfiler.takeHeapSnapshot',{reportProgress:false,captureNumericValue:false})
    }finally{
      if(!wc.isDestroyed()&&cdp.isAttached())await cdp.sendCommand('HeapProfiler.disable').catch(()=>{})
    }
  }
  busy.add(wc)
  try{
    // A timed-out job may still emit untagged chunks. Prevent another capture until it settles.
    await Promise.race([job().finally(()=>busy.delete(wc)),deadline])
    if(bytes>maxBytes)throw Error('Снимок памяти превышает 16 МиБ.')
    if(stopped||!valid())throw stale()
    return summarize(chunks.join(''))
  }finally{
    stopped=true
    clearTimeout(timer)
    cdp.off('message',receive)
    chunks.length=0
  }
}

function summary(heap:Heap){
  const {groups,...totals}=heap
  const classes=[...groups.values()].sort((a,b)=>b.selfBytes-a.selfBytes).slice(0,40)
    .map(({name,count,selfBytes})=>({name,count,selfBytes}))
  return {...totals,classes,truncated:classes.length<groups.size}
}

function compare(first:Heap,last:Heap){
  const changes=[]
  for(const name of new Set([...first.groups.keys(),...last.groups.keys()])){
    const a=first.groups.get(name),b=last.groups.get(name)
    const countDelta=(b?.count??0)-(a?.count??0),selfBytesDelta=(b?.selfBytes??0)-(a?.selfBytes??0)
    if(countDelta||selfBytesDelta)changes.push({name,countDelta,selfBytesDelta})
  }
  changes.sort((a,b)=>Math.abs(b.selfBytesDelta)-Math.abs(a.selfBytesDelta))
  return {id:first.id,otherId:last.id,nodeDelta:last.nodeCount-first.nodeCount,
    selfBytesDelta:last.selfBytes-first.selfBytes,objectDelta:last.objectCount-first.objectCount,
    classes:changes.slice(0,40),truncated:changes.length>40}
}

export async function inspectHeap(wc:WebContents,scope:string,op:string,
  args:{id?:string;otherId?:string;query?:string;objectId?:string},valid:()=>boolean):Promise<Record<string,unknown>>{
  if(wc.isDestroyed()||!valid())throw stale()
  if(op==='heap.snapshot'){
    if(busy.has(wc))throw Error('Снимок памяти ещё создаётся.')
    const owner=openCache(wc,scope)
    const result=await capture(wc,()=>cache.get(wc)===owner&&!wc.isDestroyed()&&valid())
    if(cache.get(wc)!==owner||wc.isDestroyed()||!valid())throw stale()
    owner.heaps.push(result)
    if(owner.heaps.length>2)owner.heaps.shift()
    return summary(result)
  }
  const owner=cache.get(wc)
  if(!owner||owner.scope!==scope)throw stale()
  const heap=owner.heaps.find(h=>h.id===args.id)
  if(!heap)throw stale()
  if(op==='heap.summary')return summary(heap)
  if(op==='heap.compare'){
    const other=owner.heaps.find(h=>h.id===args.otherId)
    if(!other)throw stale()
    return compare(heap,other)
  }
  if(op==='heap.query'&&typeof args.query==='string'&&args.query.length<=128){
    const objects:Instance[]=[]
    let count=0,selfBytes=0
    const query=args.query.toLowerCase()
    for(const group of heap.groups.values()){
      if(!group.name.toLowerCase().includes(query))continue
      count+=group.count
      selfBytes+=group.selfBytes
      objects.push(...group.objects.slice(0,sampleLimit-objects.length))
    }
    return {id:heap.id,query:args.query,count,selfBytes,objects,truncated:count>objects.length}
  }
  if(op==='heap.object'){
    for(const group of heap.groups.values()){
      const object=group.objects.find(item=>item.objectId===args.objectId)
      if(object)return {id:heap.id,object}
    }
  }
  throw stale()
}
