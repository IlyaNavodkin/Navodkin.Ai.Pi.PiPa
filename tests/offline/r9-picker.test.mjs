import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID as uuid} from 'node:crypto'
import {localizedIssue} from '../../apps/desktop/renderer/ui/annotation-editor.ts'
import {captureText} from '../../packages/contracts/capture-status.ts'
import {AnnotationPicker} from '../../apps/desktop/main/annotation-picker.ts'
import {hitTarget,cropBounds,validPick,validMarkImage,isBrowserMark,validMarkTarget} from '../../packages/contracts/browser-picker.ts'
import {isBrowserAnnotation} from '../../packages/contracts/browser.ts'
import {isDesktopRequest,isCoreRequest} from '../../packages/contracts/index.ts'
import {fixturePng} from './fixtures/browser-capture-png.mjs'
import {makeCoreWorkerFixture,until} from './fixtures/core-worker-harness.mjs'

const targets=[{role:'section',box:{x:0,y:0,width:10000,height:10000}},{role:'heading',box:{x:280,y:180,width:6000,height:2200}}]
const initial=()=>({projectId:uuid(),conversationId:uuid(),id:uuid(),tabId:uuid(),documentId:uuid()})
const freeze=s=>({...s,kind:'frame',title:'Demo',url:'https://example.org/docs',capturedAt:new Date().toISOString(),width:1280,height:800,bytes:fixturePng(),targets})
const select=(scope,kind='element')=>{
  const picker=new AnnotationPicker()
  assert.ok(picker.finish(picker.begin(scope),freeze(scope)))
  const {annotation}=picker.pick(scope,kind==='region'?{kind,box:targets[0].box}:{kind,index:1},'  Increase heading spacing ')
  const image={id:scope.id,width:2,height:2,base64:fixturePng().toString('base64')}
  picker.remember(annotation,image)
  return {picker,annotation,image}
}

test('OpenCode-style attempt transitions: stale cancellation, replacement and wrong owner cannot resolve the current frame',()=>{
  const p=new AnnotationPicker(),old=initial(),current=initial()
  const stale=p.begin(old),fresh=p.begin(current)
  assert.equal(p.cancel(old),false);assert.equal(p.finish(stale,freeze(old)),false)
  for(const k of Object.keys(current))assert.equal(p.finish(fresh,freeze({...current,[k]:uuid()})),false)
  assert.ok(p.finish(fresh,freeze(current)));assert.ok(p.frozen);assert.throws(()=>p.begin(old))
  for(const k of Object.keys(current))assert.throws(()=>p.pick({...current,[k]:uuid()},{kind:'element',index:0},'hi'))
  assert.throws(()=>p.pick(current,{kind:'element',index:2},'hi'))
  assert.ok(p.cancel(current));assert.ok(!p.busy);assert.equal(p.finish(fresh,freeze(current)),false)
})

test('selection uses inner visible target and rounds outwards at image edges; rejects unsupported payloads',()=>{
  assert.ok(targets.every(validMarkTarget))
  assert.equal(hitTarget(targets,280,180),1);assert.equal(hitTarget(targets,6280,180),0);assert.equal(hitTarget(targets,-1,-1),-1)
  assert.deepEqual(cropBounds({x:9999,y:9999,width:1,height:1},421,677),{x:420,y:676,width:1,height:1})
  assert.deepEqual(cropBounds({x:1250,y:1000,width:5000,height:1000},100,100),{x:12,y:10,width:51,height:10})
  assert.throws(()=>cropBounds({x:-1,y:9999,width:2,height:1},421,677))
  const s=initial(),cmd={...s,type:'attach',note:'Apply',selection:{kind:'element',index:0}}
  for(const valid of [{type:'begin',...s},{type:'cancel',...s},cmd,{...cmd,selection:{kind:'region',box:targets[0].box}}])assert.ok(validPick(valid,800))
  for(const invalid of [{note:' '},{note:'a'.repeat(801)},{selection:{kind:'element',index:72}},{selection:{kind:'region',box:{...targets[0].box,x:1}}},{bytes:1}])
    assert.ok(!validPick({...cmd,...invalid},800))
  for(const role of ['textbox','combobox'])assert.ok(validMarkTarget({...targets[0],role}))
  assert.ok(!validMarkTarget({...targets[0],role:'password'}))
})

test('only the note is editable after selection; metadata and crop stay bound to one chat and one document',()=>{
  const s=initial(),{picker,annotation,image}=select(s)
  assert.ok(isBrowserAnnotation(annotation));assert.ok(isBrowserMark(annotation.mark));assert.ok(validMarkImage(image))
  assert.ok(!validMarkImage({...image,base64:'x'.repeat(174764)}))
  assert.equal(annotation.mark.role,'heading')
  assert.ok(!isBrowserAnnotation({...annotation,quote:'injected'}))
  assert.ok(!isBrowserAnnotation({...annotation,mark:{...annotation.mark,payload:'x'}}))
  assert.deepEqual(picker.frames([{...annotation,note:'Reworded'}]),[image])
  for(const patch of [{projectId:uuid()},{conversationId:uuid()},{tabId:uuid()},{documentId:uuid()},{url:'https://localhost/'},{mark:{...annotation.mark,box:targets[0].box}}])
    assert.throws(()=>picker.frames([{...annotation,...patch}]))
  picker.clear();assert.throws(()=>picker.frames([annotation]))
  assert.equal(select(initial(),'region').annotation.mark.kind,'region')
})

test('real IPC → Core → SDK worker: crop and queue commit once; no pixels in prompt or normal history; scoped read survives restart',async t=>{
  const f=await makeCoreWorkerFixture(t),c=f.start()
  const project=await c.request({type:'project.create',root:f.project}),chat=await c.request({type:'conversation.create',projectId:project.id})
  const s={...initial(),projectId:project.id,conversationId:chat.id}
  const {annotation,image}=select(s)
  const request={type:'turn.send',requestId:uuid(),conversationId:chat.id,message:'Check this heading.',annotations:[annotation]}
  const envelope={type:'browser.annotation.send',request,images:[image]}
  assert.ok(isCoreRequest(envelope));assert.ok(!isDesktopRequest(envelope))
  assert.ok(!isCoreRequest({...envelope,images:[{...image,base64:'x'.repeat(200000)}]}))
  await assert.rejects(c.request(request))
  await assert.rejects(c.request({...envelope,images:[{...image,base64:'AAAA'}]}))
  await assert.rejects(c.request({...envelope,request:{...request,conversationId:uuid()}}))
  assert.equal((await c.request({type:'snapshot',conversationId:chat.id})).turns.length,0)
  const turn=await c.request(envelope)
  assert.equal((await c.request(envelope)).id,turn.id)
  await until(async()=>(await c.request({type:'snapshot',conversationId:chat.id})).turns[0]?.status==='succeeded')
  const raw=await f.readTrace(),calls=raw.filter(a=>a.kind==='prompt')
  assert.equal(calls.length,1);assert.match(calls[0].input,/Increase heading spacing/);assert.match(calls[0].input,/historical viewport/)
  assert.doesNotMatch(calls[0].input,/iVBOR|base64|data:image/)
  await c.close()
  const second=f.start()
  const snap=await second.request({type:'snapshot',conversationId:chat.id})
  assert.equal(snap.turns.length,1)
  assert.equal(snap.turns[0].annotations[0].mark.id,s.id)
  assert.doesNotMatch(JSON.stringify(snap),/iVBOR|base64|data:image/)
  const scope={type:'browser.capture.bytes',id:s.id,projectId:project.id,conversationId:chat.id,turnId:turn.id}
  assert.equal((await second.request(scope)).base64,image.base64)
  for(const k of ['id','projectId','conversationId','turnId'])await assert.rejects(second.request({...scope,[k]:uuid()}))
  await assert.rejects(second.request({...envelope,request:{...request,requestId:uuid()}}))
  assert.equal((await second.request({type:'snapshot',conversationId:chat.id})).turns.length,1)
})

test('live inspector keeps the DOM path with the marked image and localizes stale selection',()=>{
  const scope=initial(),picker=new AnnotationPicker()
  const path='body > main > div:nth-of-type(3) > form > div'
  assert.ok(validPick({...scope,type:'inspect'},800))
  assert.ok(!validPick({...scope,type:'inspect',path},800))
  assert.ok(picker.finish(picker.begin(scope),{...freeze(scope),targets:[targets[0]],path}))
  const {annotation}=picker.pick(scope,{kind:'element',index:0},'')
  assert.ok(isBrowserAnnotation(annotation))
  assert.equal(annotation.mark.path,path)
  assert.equal(annotation.sendImage,true)
  for(const other of ['body > #private','input[value=secret]','p\n > div','a'.repeat(513),'div:nth-of-type(0)']){
    assert.ok(!isBrowserMark({...annotation.mark,path:other}))
  }
  for(const language of ['ru','en']){
    const message=localizedIssue(Error(captureText('BRW-309')),language)
    assert.ok(message)
    assert.doesNotMatch(message,/BRW|tabId|documentId|browser_tabs/)
  }
})
