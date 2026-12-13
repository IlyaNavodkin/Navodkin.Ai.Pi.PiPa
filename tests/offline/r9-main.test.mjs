import test from 'node:test'
import assert from 'node:assert/strict'
import {fileURLToPath} from 'node:url'
import {registerHooks} from 'node:module'
import {randomUUID as uuid} from 'node:crypto'
import {FakeWindow,Notification} from './fixtures/r9-native-double.mjs'
import {defaultNotices} from '../../packages/contracts/notices.ts'
const hook=registerHooks({resolve(id,context,next){
  return id==='electron'?{url:new URL('./fixtures/r9-native-double.mjs',import.meta.url).href,shortCircuit:true}:next(id,context)
}})
const {BrowserRuntime}=await import('../../apps/desktop/main/browser-runtime.ts')
const {nativeNotices}=await import('../../apps/desktop/main/notifications.ts')
hook.deregister()

test('R9 main with Electron double: one frozen owner, no agent overlap, reattach at resized bounds, navigation invalidation, redacted faults',async t=>{
  const window=new FakeWindow(),states=[],faults=[]
  const runtime=new BrowserRuntime(window,s=>states.push(s),undefined,(...args)=>faults.push(args))
  t.after(()=>runtime.close())
  const owner={projectId:uuid(),conversationId:uuid()},layout={type:'layout',...owner,canNavigate:true,canControl:true,bounds:{x:1,y:2,width:360,height:200}}
  runtime.handle(layout)
  runtime.handle({type:'navigate',projectId:owner.projectId,url:'https://example.org/docs?secret=NEVER#here'})
  assert.ok(runtime.readyFor(owner))
  const contents=window.view.webContents
  const pick=()=>{const {id:tabId,documentId}=states.at(-1).tabs[0];return {tabId,documentId,id:uuid(),...owner}}
  const p=pick(),reply=await runtime.pick({...p,type:'begin'})
  assert.equal(reply.kind,'frame');assert.equal(reply.url,'https://example.org/docs')
  assert.equal(window.view,null);assert.equal(runtime.readyFor(owner),false)
  await assert.rejects(runtime.observe({...owner,type:'tabs'}))
  assert.throws(()=>runtime.handle({type:'tab.new',projectId:owner.projectId}))
  const attach={type:'attach',...p,selection:{kind:'element',index:0},note:' Heading '}
  await assert.rejects(runtime.pick({...attach,conversationId:uuid()}))
  runtime.handle({...layout,bounds:{...layout.bounds,width:280}})
  assert.equal(window.view,null)
  const approved=await runtime.pick(attach)
  assert.equal(approved.kind,'attached');assert.equal(approved.annotation.note,'Heading')
  assert.deepEqual(runtime.picker.frames([approved.annotation]).map(x=>[x.width,x.height]),[[180,40]])
  assert.equal(window.view.bounds.width,280);assert.ok(runtime.readyFor(owner))
  const alt=pick()
  await runtime.pick({...alt,type:'begin'})
  contents.emit('did-navigate-in-page',{},'https://example.org/docs#new',true)
  assert.ok(window.view);assert.ok(runtime.readyFor(owner));assert.equal(runtime.picker.busy,false)
  await assert.rejects(runtime.pick({...attach,...alt}))
  contents.block=true
  await assert.rejects(runtime.pick({...pick(),type:'begin'}),/вводом/)
  assert.ok(window.view);assert.equal(runtime.picker.busy,false)
  for(let i=0;i<5;i++)contents.emit('console-message',{level:'error',message:'SECRET'})
  contents.emit('did-fail-load',{},-62,'SECRET','https://example.invalid',true)
  contents.emit('render-process-gone',{},'SECRET')
  assert.deepEqual(faults,['BRW-305','BRW-303','BRW-304'].map(code=>[code,owner.projectId]))
})
test('R9 main with Electron double: native click restores the target, burst sound gating, unsupported service emits a safe failure',()=>{
  const win=new FakeWindow(),failures=[]
  const queue=nativeNotices(win,()=>'ru',id=>failures.push(id))
  const item={eventId:'SECRET',kind:'questions',scope:'chat',targetId:uuid(),projectId:uuid()}
  queue.configure(defaultNotices);queue.receive(item);queue.receive(item)
  assert.equal(Notification.instances.length,1)
  const icon=fileURLToPath(new URL('../../apps/desktop/renderer/pi-pa.png',import.meta.url))
  assert.deepEqual(Notification.instances[0].options,{title:'Pi Pa',icon,body:'Агент ждёт ответа',silent:true})
  win.minimized=true
  Notification.instances[0].emit('click')
  assert.ok(win.focused&&win.shown&&!win.minimized)
  assert.equal(win.actions.at(-1).action,'open');assert.deepEqual(win.actions.at(-1).notice,item)
  Notification.supported=false;queue.receive({...item,eventId:uuid(),kind:'completed'})
  assert.deepEqual(win.actions.filter(e=>e.action==='sound').map(e=>e.notice.kind),['questions','completed'])
  assert.equal(win.actions.at(-1).action,'failed');assert.deepEqual(failures,[item.projectId])
  queue.configure({...defaultNotices,system:false,sound:false})
  queue.receive({...item,eventId:uuid()});assert.equal(win.actions.at(-1).action,'show')
  assert.equal(win.actions.filter(e=>e.action==='sound').length,2)
  assert.equal(failures.length,1);win.emit('closed')
})
