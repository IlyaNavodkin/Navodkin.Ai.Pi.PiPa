import {randomUUID} from 'node:crypto'
import type {WebContents} from 'electron'

// Keep the measurement local to the selected renderer. Chromium-wide tracing
// would include other projects, the application and unrelated tabs.
const WORLD=1002
const MAX_DURATION=60_000
const COMMAND_TIMEOUT=2_200
type Summary={durationMs:number} & Record<string,unknown>
type Recording={
  wc:WebContents
  scope:string
  cpu:boolean
  id:string
  phase:'starting'|'active'|'stopping'|'finished'
  result?:Summary
  release:()=>void
  dispose:()=>void
}
const recordings=new Set<Recording>()

// This function runs in a separate isolated world. Only a Main-generated UUID
// and fixed control parameters cross into the page, never tool-supplied code.
// https://developer.mozilla.org/en-US/docs/Web/API/PerformanceObserver/observe
function pageTrace(id:string,start:boolean,maxDuration:number){
  type Sample={type:string;startMs:number;durationMs:number;name?:string;value?:number}
  const state=globalThis as typeof globalThis & {__piTrace?:{id:string;stop:()=>Summary}}
  if(!start)return state.__piTrace?.id===id?state.__piTrace.stop():null
  if(state.__piTrace)return null
  const began=performance.now()
  const types=['longtask','measure','paint','layout-shift'].filter(t=>PerformanceObserver.supportedEntryTypes.includes(t))
  const events:Sample[]=[]
  let longTasks=0,longestTaskMs=0,blockingMs=0,layoutShiftScore=0,total=0
  const round=(n:number)=>Math.round(n*100)/100
  const collect=(entries:PerformanceEntry[])=>{
    for(const entry of entries){
      const {entryType:type,duration,startTime}=entry
      if(startTime<began||!Number.isFinite(duration)||duration<0)continue
      const event:Sample={type,startMs:round(startTime-began),durationMs:round(duration)}
      if(type==='longtask'){
        longTasks++
        longestTaskMs=Math.max(longestTaskMs,duration)
        blockingMs+=Math.max(0,duration-50)
      }else if(type==='layout-shift'){
        const shift=entry as PerformanceEntry & {value:number;hadRecentInput:boolean}
        if(!shift.hadRecentInput)layoutShiftScore+=shift.value
        event.value=shift.value
      }else if(/^[a-zA-Z_][\w.-]{0,63}$/.test(entry.name))event.name=entry.name
      total++
      // Retain slow events even when a page emits thousands of user timings.
      if(events.length===48&&events[47].durationMs>=event.durationMs)continue
      events.push(event)
      events.sort((a,b)=>b.durationMs-a.durationMs)
      if(events.length>48)events.pop()
    }
  }
  const observer=new PerformanceObserver(list=>collect(list.getEntries()))
  observer.observe({entryTypes:types})
  const timer=setTimeout(()=>{if(state.__piTrace?.id===id)state.__piTrace.stop()},maxDuration)
  state.__piTrace={id,stop(){
    delete state.__piTrace
    clearTimeout(timer)
    collect(observer.takeRecords())
    observer.disconnect()
    return {durationMs:round(performance.now()-began),types,longTasks,longestTaskMs:round(longestTaskMs),
      blockingMs:round(blockingMs),layoutShiftScore,total,truncated:total>events.length,
      events:events.sort((a,b)=>a.startMs-b.startMs)}
  }}
  return true
}

function trace(r:Recording,start:boolean){
  const code='('+pageTrace.toString()+')('+JSON.stringify(r.id)+','+start+','+MAX_DURATION+')'
  return r.wc.executeJavaScriptInIsolatedWorld(WORLD,[{code}])
}

// https://chromedevtools.github.io/devtools-protocol/tot/Profiler/#type-Profile
type Profile={startTime:number;endTime:number;nodes:{id:number;callFrame:{functionName:string}}[]
  samples?:number[];timeDeltas?:number[]}
function summarizeCpu(profile:Profile):Summary{
  const {startTime,endTime,nodes,samples=[],timeDeltas=[]}=profile
  if(!Number.isFinite(endTime-startTime)||endTime<startTime)throw Error()
  const names=new Map<number,string>()
  for(const node of nodes){
    const name=node.callFrame.functionName
    names.set(node.id,/^(?:[\w$. -]{1,80}|\((?:idle|program|garbage collector|root)\))$/.test(name)?name:'(anonymous)')
  }
  const byName=new Map<string,{name:string;samples:number;selfMs:number}>()
  for(const [index,sample] of samples.entries()){
    const name=names.get(sample)??'(unknown)'
    const row=byName.get(name)??{name,samples:0,selfMs:0}
    row.samples++
    row.selfMs+=Math.max(0,timeDeltas[index]??0)/1000
    byName.set(name,row)
  }
  const functions=[...byName.values()].sort((a,b)=>b.selfMs-a.selfMs||b.samples-a.samples).slice(0,40)
  for(const row of functions)row.selfMs=Math.round(row.selfMs*100)/100
  return {durationMs:(endTime-startTime)/1000,samples:samples.length,functions,truncated:byName.size>functions.length}
}

async function bounded<T>(promise:Promise<T>):Promise<T>{
  let timer:NodeJS.Timeout|undefined
  try{
    return await Promise.race([promise,new Promise<never>((_,reject)=>{
      timer=setTimeout(()=>reject(Error()),COMMAND_TIMEOUT)
    })])
  }finally{clearTimeout(timer)}
}

function reserve(wc:WebContents,scope:string,cpu:boolean):Recording{
  const cdp=wc.debugger
  let released=false
  const navigate=(event:{isMainFrame:boolean})=>{if(event.isMainFrame)r.dispose()}
  const sameDocument=(_event:unknown,_url:string,main:boolean)=>{if(main)r.dispose()}
  const detached=()=>{released=true;r.dispose()}
  const r:Recording={wc,scope,cpu,id:randomUUID(),phase:'starting',
    release(){
      if(released)return
      released=true
      if(cpu)cdp.off('detach',detached)
      if(r.result)timer.refresh()
      if(wc.isDestroyed())return
      // The debugger transport also services device emulation, screenshots
      // and headless input. Disable only our domain, never detach it.
      if(cpu&&cdp.isAttached())void cdp.sendCommand('Profiler.disable').catch(()=>{})
      if(!cpu&&r.phase!=='stopping')void trace(r,false).catch(()=>{})
    },
    dispose(){
      if(!recordings.delete(r))return
      clearTimeout(timer)
      wc.off('did-start-navigation',navigate)
      wc.off('did-navigate-in-page',sameDocument)
      wc.off('destroyed',r.dispose)
      wc.off('render-process-gone',r.dispose)
      r.release()
    }}
  recordings.add(r)
  const timer=setTimeout(r.dispose,MAX_DURATION)
  timer.unref()
  wc.on('did-start-navigation',navigate)
  wc.on('did-navigate-in-page',sameDocument)
  wc.once('destroyed',r.dispose)
  wc.once('render-process-gone',r.dispose)
  if(cpu)cdp.once('detach',detached)
  return r
}

export function endProfiles(turnId:string){
  for(const r of recordings)if(r.scope.startsWith(turnId+'/'))r.dispose()
}

export async function inspectProfile(wc:WebContents,scope:string,op:string,id:string|undefined,valid:()=>boolean):Promise<Record<string,unknown>>{
  const rejected=(reason:string)=>({outcome:'rejected',reason})
  if(!/^(cpu|trace)\.(start|stop|analyze)$/.test(op)||!valid()||wc.isDestroyed())return rejected('invalid_target')
  const cpu=op.startsWith('cpu.')
  const previous=[...recordings].find(r=>r.wc===wc&&r.cpu===cpu)
  const start=op.endsWith('.start')
  if(start){
    if(id!==undefined)return rejected('unexpected_id')
    if(previous&&previous.phase!=='finished')return rejected('already_recording')
    previous?.dispose()
  }else{
    if(!previous||previous.scope!==scope||previous.id!==id)return rejected('stale_recording')
    if(op.endsWith('.analyze'))return previous.result?{outcome:'applied',id,...previous.result}:rejected('stop_first')
    if(previous.phase!=='active')return rejected('not_recording')
  }
  const r=start?reserve(wc,scope,cpu):previous!
  const current=()=>recordings.has(r)&&!wc.isDestroyed()&&valid()
  let sent=false
  try{
    const cdp=wc.debugger
    if(start){
      if(cpu){
        if(!cdp.isAttached())cdp.attach()
        await bounded(cdp.sendCommand('Profiler.enable'))
        if(!current())throw Error()
      }
      sent=true
      if(cpu)await bounded(cdp.sendCommand('Profiler.start'))
      else if(await bounded(trace(r,true))!==true)throw Error()
      if(!current())throw Error()
      r.phase='active'
      return {outcome:'applied',id:r.id,maxDurationMs:MAX_DURATION}
    }
    r.phase='stopping'
    sent=true
    const result=cpu?summarizeCpu((await bounded(cdp.sendCommand('Profiler.stop'))).profile):await bounded(trace(r,false))
    if(!current()||!result||!Number.isFinite(result.durationMs))throw Error()
    r.result=result
    r.release()
    r.phase='finished'
    return {outcome:'applied',id,durationMs:result.durationMs}
  }catch{
    r.dispose()
    return sent?{outcome:'unknown',reason:'profile_interrupted'}:rejected('profiler_unavailable')
  }
}
