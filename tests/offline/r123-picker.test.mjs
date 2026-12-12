import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID as uuid} from 'node:crypto'
import {registerHooks} from 'node:module'
import {validPick,isBrowserMark} from '../../packages/contracts/browser-picker.ts'
import {MAX_ANNOTATION_NOTE,isBrowserCommand,isBrowserAnnotation} from '../../packages/contracts/browser.ts'
import {modelBrowserNote} from '../../packages/core/browser-subject.ts'
import {FakeWindow,nativeImage} from './fixtures/r9-native-double.mjs'

const hook=registerHooks({resolve(id,context,next){
  return id==='electron'?{url:new URL('./fixtures/r9-native-double.mjs',import.meta.url).href,shortCircuit:true}:next(id,context)
}})
const {BrowserRuntime}=await import('../../apps/desktop/main/browser-runtime.ts')
hook.deregister()

const element=(index,note='')=>({selection:{kind:'element',index},note})
const region=(x,y,note='')=>({selection:{kind:'region',box:{x,y,width:2000,height:2000}},note})
const four=[element(0,'  Heading  '),region(1000,5100,'Left'),element(1),region(6000,5100,'Right')]
const mask={x:7500,y:500,width:2000,height:3000}
async function fixture(t){
  const win=new FakeWindow(),states=[]
  const runtime=new BrowserRuntime(win,state=>states.push(state))
  t.after(()=>runtime.close())
  const owner={projectId:uuid(),conversationId:uuid()}
  runtime.handle({type:'layout',...owner,canControl:true,canNavigate:true,bounds:{x:1,y:2,width:360,height:200}})
  runtime.handle({type:'navigate',projectId:owner.projectId,url:'https://example.org/docs?token=redacted#hash'})
  const contents=win.view.webContents
  contents.masks=[mask]
  contents.targets=[
    {role:'heading',box:{x:500,y:500,width:3000,height:1000}},
    {role:'heading',box:{x:4100,y:1400,width:3000,height:1500}}
  ]
  const {id:tabId,documentId}=states.at(-1).tabs[0]
  const scope={...owner,tabId,documentId,id:uuid()}
  const frame=await runtime.pick({...scope,type:'begin'})
  const command={...scope,type:'attachMany',items:four}
  return {runtime,win,contents,frame,command,scope}
}

test('batch IPC accepts only 1–4 complete selections and no caller-provided identity or bytes',()=>{
  const scope={type:'attachMany',id:uuid(),projectId:uuid(),conversationId:uuid(),tabId:uuid(),documentId:uuid()}
  const valid=(items,extra)=>validPick({...scope,items,...extra},MAX_ANNOTATION_NOTE)
  assert.ok(valid(four))
  assert.ok(valid([element(0,'x'.repeat(MAX_ANNOTATION_NOTE))]))
  for(const items of [[],[...four,element(0)],undefined,null,Array(2),[null],[element(72)],
    [region(9000,500)],[element(0,' ')],[element(0,'x'.repeat(MAX_ANNOTATION_NOTE+1))],
    [element(0,'a\0b')],[{...element(0),id:uuid()}],[{...element(0),bytes:new Uint8Array(1)}],
    [{...element(0),sendImage:true}],[{note:'missing selection'}]]){
    assert.equal(valid(items),false)
  }
  assert.equal(valid(four,{extra:true}),false)
  assert.equal(valid(four,{tabId:'invalid'}),false)
})

test('open source selects only the scoped document and carries no action target',async t=>{
  const {runtime,command}=await fixture(t)
  const {annotation:a}=(await runtime.pick(command)).items[0]
  const {projectId,conversationId,tabId,documentId,url}=a
  const open={type:'annotation.open',projectId,conversationId,tabId,documentId,url}
  assert.ok(isBrowserCommand(open))
  assert.equal(runtime.handle(open).activeTabId,tabId)
  assert.throws(()=>runtime.handle({...open,conversationId:uuid()}))
  for(const extra of [{ref:'old'},{url:url+'?key=x'},{url:url+'#fragment'},{url:'pipa-project://'+uuid()+'/index.html'}])
    assert.equal(isBrowserCommand({...open,...extra}),false)
  const local={...a,url:'pipa-project://'+projectId+'/demo/index.html',sendImage:true}
  assert.ok(isBrowserAnnotation(local))
  assert.equal(modelBrowserNote(local).source,'project:/demo/index.html')
  assert.equal(isBrowserAnnotation({...local,mark:undefined}),false)
})

test('mixed marks share one frame, maintain display order and keep independent editable drafts',async t=>{
  const {runtime,win,contents,frame,command,scope}=await fixture(t)
  const reply=await runtime.pick(command)
  assert.equal(reply.kind,'attachedMany')
  const annotations=reply.items.map(i=>i.annotation)
  assert.equal(annotations[0].mark.id,scope.id)
  assert.equal(new Set(annotations.map(a=>a.mark.id)).size,4)
  assert.deepEqual(annotations.map(a=>a.mark.kind),['element','region','element','region'])
  assert.deepEqual(annotations.map(a=>a.note),['Heading','Left','','Right'])
  assert.deepEqual(annotations[2].mark.order,{ordinal:2,total:2})
  for(const a of annotations){
    assert.ok(isBrowserMark(a.mark))
    for(const k of ['projectId','conversationId','tabId','documentId'])assert.equal(a[k],scope[k])
    assert.equal(a.url,'https://example.org/docs')
    assert.equal(a.mark.capturedAt,frame.capturedAt)
  }
  const edited=annotations.map((a,i)=>({...a,note:'edited '+i,...(i%2?{sendImage:true}:{})}))
  const images=runtime.picker.frames(edited)
  // The second heading spans [147.6, 255.6) px and is rounded outward.
  assert.deepEqual(images.map(i=>[i.width,i.height]),[[108,20],[72,40],[109,30],[72,40]])
  images.forEach((image,index)=>{
    assert.equal(image.id,annotations[index].mark.id)
    assert.equal(image.base64,Buffer.from(reply.items[index].bytes).toString('base64'))
  })
  assert.deepEqual(runtime.picker.frames([edited[3],edited[0]]),[images[3],images[0]])
  assert.throws(()=>runtime.picker.frames([{...edited[0],documentId:uuid()}]))
  assert.equal(contents.captures,1)
  assert.equal(runtime.picker.busy,false)
  assert.equal(win.view.webContents,contents)
  await assert.rejects(runtime.pick(command))
})

test('invalid last mark or failed second crop publishes nothing, selection can be fixed without recapture',async t=>{
  const {runtime,command,scope,contents}=await fixture(t)
  const probe=runtime.picker.pick(scope,four[0].selection,four[0].note).annotation
  for(const invalid of [{...command,conversationId:uuid()},{...command,documentId:uuid()},
    {...command,items:[four[0],element(5)]},{...command,items:[four[0],region(7500,500)]}]){
    await assert.rejects(runtime.pick(invalid))
    assert.throws(()=>runtime.picker.frames([probe]))
    assert.ok(runtime.picker.frozen)
  }
  const decode=nativeImage.createFromBuffer
  let crops=0
  nativeImage.createFromBuffer=bytes=>{
    const image=decode(bytes)
    return {...image,crop:bounds=>++crops===2?{isEmpty:()=>true}:image.crop(bounds)}
  }
  try{await assert.rejects(runtime.pick(command),/BRW-315/)}finally{nativeImage.createFromBuffer=decode}
  assert.equal(crops,2)
  assert.throws(()=>runtime.picker.frames([probe]))
  assert.ok(runtime.picker.frozen)
  const fixed=await runtime.pick({...command,items:[four[2]]})
  assert.equal(fixed.items[0].annotation.mark.order.ordinal,2)
  assert.equal(contents.captures,1)
})

test('navigating or cancelling invalidates the entire batch',async t=>{
  for(const reason of ['navigation','cancel']){
    const {runtime,contents,command,scope,win}=await fixture(t)
    if(reason==='navigation')contents.emit('did-navigate-in-page',{},'https://example.org/docs#next',true)
    else await runtime.pick({...scope,type:'cancel'})
    assert.equal(runtime.picker.busy,false)
    assert.equal(win.view.webContents,contents)
    await assert.rejects(runtime.pick(command))
  }
})
