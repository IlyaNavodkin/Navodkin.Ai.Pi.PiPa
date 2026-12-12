import test from 'node:test'
import assert from 'node:assert/strict'
import {registerHooks} from 'node:module'
import {randomUUID as uuid} from 'node:crypto'
import {FakeWindow,nativeImage} from './fixtures/r9-native-double.mjs'
import {captureCoordinator,cropPixels,captureScale} from '../../apps/desktop/main/opencode-capture.ts'
import {checkedPlan,confirmPlan,redactBitmap,inspectProtectedDocument} from '../../apps/desktop/main/browser-protection.ts'
import {captureIssue,captureText,captureError} from '../../packages/contracts/capture-status.ts'
import {touchesMask} from '../../packages/contracts/browser-picker.ts'
import {auditToolOutput} from '../../packages/pi-adapter/src/tool-audit-projection.ts'
import {outputLines} from '../../apps/desktop/renderer/ui/audit-lines.ts'
import {parseObservation} from '../../packages/pi-adapter/src/browser-channel.ts'
import {runInNewContext} from 'node:vm'
const hook=registerHooks({resolve(id,context,next){
  return id==='electron'?{url:new URL('./fixtures/r9-native-double.mjs',import.meta.url).href,shortCircuit:true}:next(id,context)
}})
const {BrowserRuntime}=await import('../../apps/desktop/main/browser-runtime.ts')
hook.deregister()
const mask={x:6500,y:500,width:3000,height:3700}
const heading={role:'heading',box:{x:500,y:500,width:4500,height:2200}}
function fixture(t){
  const window=new FakeWindow(),states=[]
  const runtime=new BrowserRuntime(window,s=>states.push(s))
  t.after(()=>runtime.close())
  const owner={projectId:uuid(),conversationId:uuid()}
  const layout={type:'layout',...owner,canControl:true,canNavigate:true,bounds:{x:2,y:1,width:360,height:200}}
  runtime.handle(layout)
  runtime.handle({type:'navigate',projectId:owner.projectId,url:'https://example.org/gallery?denied=hidden#temporary'})
  const contents=window.view.webContents
  contents.masks=[mask];contents.targets=[heading,{role:'image',box:mask}]
  const target=()=>{const {id:tabId,documentId}=states.at(-1).tabs[0];return {tabId,documentId}}
  const begin=()=>({type:'begin',id:uuid(),...owner,...target()})
  const shot=(t=target(),signal)=>runtime.observe({...owner,type:'screenshot',target:t},signal)
  return {runtime,owner,layout,window,contents,target,begin,shot,states}
}
test('visible but unfocused: local mask, unmasked heading, no pixel input through an embed; hidden and unfocused differ',async t=>{
  const {runtime,owner,window,contents,shot,target}=fixture(t)
  const result=await shot()
  assert.equal(result.maskedRegions,1);assert.equal(result.url,'https://example.org/gallery')
  assert.equal(contents.styles.size,0);assert.equal(contents.styleOptions.cssOrigin,'user')
  const pixel=(x,y)=>[...nativeImage.lastBitmap.subarray((y*360+x)*4,(y*360+x)*4+4)]
  assert.deepEqual(pixel(300,40),[92,92,92,255]);assert.deepEqual(pixel(28,40),[223,223,223,223])
  let approvals=0
  const click=()=>runtime.input({...owner,actionId:uuid(),type:'input',target:{...target(),screenshotId:result.screenshotId},
    operation:{kind:'click-at',x:300,y:40}},async()=>{approvals++;return true})
  assert.equal(captureIssue((await click()).message),'BRW-308')
  window.focus()
  assert.equal(captureIssue((await click()).message),'BRW-314');assert.equal(approvals,0)
  window.minimized=true
  await assert.rejects(shot(),/BRW-307/)
  assert.equal(contents.captures,1)
})
test('real BrowserRuntime → picker: visible frame masks only itself, refuses forged/overlapping marks, explicit attach crops the adjacent element',async t=>{
  const {runtime,owner,begin,shot,contents}=fixture(t)
  const request=begin(),frame=await runtime.pick(request)
  assert.deepEqual(frame.targets,[heading]);assert.deepEqual(frame.masks,[mask]);assert.equal(contents.styles.size,0)
  await assert.rejects(shot(),/BRW-310/)
  const command={...request,type:'attach',note:'  Check spacing.  ',selection:{kind:'region',box:mask}}
  await assert.rejects(runtime.pick({...command,conversationId:uuid()}))
  await assert.rejects(runtime.pick(command),/BRW-314/)
  assert.equal(runtime.picker.frozen,true)
  const reply=await runtime.pick({...command,selection:{kind:'element',index:0}})
  assert.equal(reply.annotation.conversationId,owner.conversationId);assert.equal(reply.annotation.note,'Check spacing.')
  assert.equal(reply.annotation.mark.role,'heading')
  assert.deepEqual(runtime.picker.frames([reply.annotation]).map(x=>[x.width,x.height]),[[162,44]])
  assert.equal(runtime.picker.busy,false)
  const region=begin();await runtime.pick(region)
  const selected=await runtime.pick({...region,type:'attach',note:'Margin',selection:{kind:'region',box:heading.box}})
  assert.equal(selected.annotation.mark.kind,'region')
})
test('picker pairs candidates with the captured geometry: two probes, one frame and no stale or embedded element',async t=>{
  const {runtime,begin,contents}=fixture(t)
  const moving={role:'image',box:{x:200,y:5000,width:900,height:900}}
  contents.onProbe=p=>{
    contents.targets=[heading,{role:'image',box:mask},{...moving,box:{...moving.box,x:contents.probes*10}}]
    return p
  }
  const frame=await runtime.pick(begin())
  assert.equal(contents.probes,2);assert.equal(contents.captures,1)
  assert.deepEqual(frame.targets,[heading])
})
test('auth, unstable geometry and an obsolete owner do not yield a receipt or a pick; sheet always removed',async t=>{
  const {contents,shot,runtime,begin,target}=fixture(t)
  contents.block=true
  await assert.rejects(shot(),/BRW-306/)
  await assert.rejects(runtime.pick(begin()),/BRW-306/)
  assert.equal(contents.captures,0);assert.equal(contents.styles.size,0)
  contents.block=false
  let i=0;contents.onProbe=p=>({...p,scrollY:i++})
  await assert.rejects(shot(),/BRW-313/);assert.equal(contents.styles.size,0)
  contents.onProbe=undefined
  await assert.rejects(shot({...target(),documentId:uuid()}),/BRW-309/)
  await assert.rejects(shot({...target(),tabId:uuid()}),/BRW-309/)
  assert.equal(contents.captures,1)
})
test('reload mid-capture and AbortSignal discard late pixels and remove CSS even while the old compositor is pending',async t=>{
  const {contents,shot,target}=fixture(t)
  for(const reload of [true,false]){
    const ctrl=new AbortController(),old=target()
    contents.barrier=Promise.withResolvers();contents.started=Promise.withResolvers()
    const result=shot(old,ctrl.signal);await contents.started.promise
    assert.equal(contents.styles.size,1)
    if(reload)await contents.loadURL('https://example.org/next');else ctrl.abort()
    await assert.rejects(result,/BRW-309/)
    assert.equal(contents.styles.size,0);assert.equal(contents.subscriptions,0)
    contents.barrier.resolve();await new Promise(r=>setImmediate(r))
    if(reload)await assert.rejects(shot(old),/BRW-309/)
    assert.equal((await shot()).documentId,target().documentId)
  }
})
test('physical page input updates userRevision without blocking Pi or the picker',async t=>{
  const {runtime,contents,owner,begin,shot,layout,states,target}=fixture(t)
  contents.emit('before-mouse-event',{}, {type:'mouseWheel'})
  const first=await shot()
  assert.equal(first.kind,'screenshot')
  assert.equal(states.at(-1).agentActivity,'reading')
  const result=await runtime.input({...owner,actionId:uuid(),type:'input',target:target(),operation:{kind:'scroll',deltaY:45}},async()=>true)
  assert.equal(result.outcome,'applied')
  assert.equal(states.at(-1).agentActivity,'acting')
  assert.equal((await shot()).userRevision,first.userRevision)
  contents.emit('before-mouse-event',{}, {type:'mouseDown'})
  runtime.handle(layout)
  assert.equal((await shot()).userRevision,first.userRevision+1)
  const p=begin();await runtime.pick(p);await runtime.pick({...p,type:'cancel'})
  assert.equal((await shot()).kind,'screenshot')
})
test('actual isolated-world function: normal page + iframe, credential/OTP and open shadow roots, unstable transforms; never reads values',()=>{
  function node(localName,hint,left=240,opacity='0'){
    return {localName,getAttribute:key=>key==='autocomplete'?hint:null,get value(){throw Error('must not inspect inputs')},
      getBoundingClientRect:()=>({left,top:60,right:left+100,bottom:120,width:100,height:60}),style:{visibility:'visible',display:'block',opacity}}
  }
  const probe=(...nodes)=>runInNewContext('('+inspectProtectedDocument.toString()+')(true)',{
    innerWidth:360,innerHeight:200,scrollX:0,scrollY:0,getComputedStyle:n=>n.style,
    document:{visibilityState:'visible',body:{},querySelectorAll:()=>nodes}})
  const frame=node('iframe')
  const p=checkedPlan(probe(node('h1'),frame));assert.equal(p.masks.length,1);assert.ok(p.masks[0].x>6000)
  assert.equal(checkedPlan(probe(node('iframe',null,600))).masks.length,0)
  for(const field of ['one-time-code','new-password','current-password','otp','pin','webauthn','код подтверждения']){
    assert.throws(()=>checkedPlan(probe(frame,node('input',field,5))),/BRW-306/)
  }
  assert.throws(()=>checkedPlan(probe({localName:'x-form',shadowRoot:{querySelectorAll:()=>[node('input','otp')]}})),/BRW-306/)
  assert.throws(()=>checkedPlan(probe(node('iframe',null,5,'1'))),/BRW-313/)
  assert.throws(()=>checkedPlan(probe(...Array(65).fill(frame))),/BRW-313/)
  assert.throws(()=>confirmPlan(p,{...p,width:400}),/BRW-313/)
})
test('upstream port: slow overlapping captures share one subscription; fast, failed and timed-out work leaks no timer',async()=>{
  const jobs=new Set(),ticks=ms=>{for(const job of [...jobs])if(job.ms===ms){jobs.delete(job);job.fn()}}
  let start=0,end=0
  const take=captureCoordinator(()=>start++,()=>end++,(ms,fn)=>{const job={ms,fn};jobs.add(job);return()=>jobs.delete(job)})
  const signal=new AbortController().signal
  assert.equal(await take(signal,async()=>7),7);assert.equal(jobs.size,0);assert.equal(start,0)
  const late=Promise.withResolvers(),a=take(signal,()=>late.promise),b=take(signal,()=>new Promise(()=>{}))
  ticks(100);assert.equal(start,1);late.resolve('ok');assert.equal(await a,'ok');assert.equal(end,0)
  ticks(2500);await assert.rejects(b,/BRW-312/);assert.equal(end,1);assert.equal(jobs.size,0)
  await assert.rejects(take(signal,async()=>{throw Error('fixture')}));assert.equal(jobs.size,0)
})
test('fractional DPI rounds outward before resize; drag crossing the protected rectangle is not a valid selection',()=>{
  const box=cropPixels({x:1,y:1,width:3,height:3},{width:125,height:175},{width:100,height:100})
  assert.deepEqual(box,{x:1,y:1,width:4,height:6})
  assert.equal(captureScale({width:2400,height:1200}),.5);assert.throws(()=>captureScale({width:20000,height:1}),/BRW-315/)
  assert.throws(()=>redactBitmap(Buffer.alloc(8),{width:3,height:1},[mask]),/BRW-313/)
  assert.ok(touchesMask([{x:20,y:10},{x:99,y:10}],100,100,[mask]))
  assert.ok(!touchesMask([{x:20,y:10},{x:39,y:10}],100,100,[mask]))
})
test('Pi adapter verifies receipt mask count and exact errors, never arbitrary browser diagnostics',()=>{
  const id=uuid(),receipt={kind:'screenshot',tabId:uuid(),documentId:uuid(),screenshotId:id,captureId:id,url:'https://example.org/',title:'',width:320,height:200,maskedRegions:2}
  const parse=result=>parseObservation({ok:true,result},'screenshot')
  assert.deepEqual(parse(receipt),receipt)
  for(const maskedRegions of [0,65,1.3,'2',-1,null])assert.throws(()=>parse({...receipt,maskedRegions}))
  assert.throws(()=>parse({...receipt,imageBase64:'NOT ALLOWED'}))
  assert.throws(()=>parseObservation({ok:false,error:captureText('BRW-306')},'screenshot'),/BRW-306/)
  assert.throws(()=>parseObservation({ok:false,error:captureText('BRW-306')+' PRIVATE'},'screenshot'),e=>!e.message.includes('PRIVATE')&&!e.message.includes('BRW-306'))
})
test('tool result projection: no generic tool can forge a reason or inject arbitrary diagnostics',()=>{
  const project=(text,name='browser_screenshot')=>auditToolOutput(name,{content:[{type:'text',text}]})
  const issue=project(captureText('BRW-307'));assert.equal(issue.captureIssue,'BRW-307')
  assert.ok(outputLines(issue,'en').some(x=>x.value.includes('Restore this window')))
  assert.equal(project(captureText('BRW-307'),'read').captureIssue,undefined)
  assert.equal(project(captureText('BRW-307')+' private').captureIssue,undefined)
  const ok=auditToolOutput('browser_screenshot',{details:{audit:{maskedRegions:2}},content:[]})
  assert.equal(ok.maskedRegions,2);assert.equal(ok.captureIssue,undefined)
})
