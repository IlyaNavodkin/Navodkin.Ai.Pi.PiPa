import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {test} from 'node:test'
import {isDesktopRequest} from '../../packages/contracts'
import {Store} from '../../packages/core/store'

test('queue commands require scoped identifiers, bounded messages and a nonempty clear selection',()=>{
  const base={type:'chat.queue',conversationId:randomUUID()}
  const turnId=randomUUID()
  assert.equal(isDesktopRequest({...base,action:'edit',turnId,message:'test'}),true)
  for(const action of [{action:'edit',turnId,message:'  '},{action:'edit',turnId,message:'a'.repeat(32769)},
    {action:'move',turnId},{action:'send'},{action:'clear',ids:[]},{action:'clear',ids:[null]},{action:'invalid'}]){
    assert.equal(isDesktopRequest({...base,...action}),false)
  }
})

test('paused queue isolates chats, refuses stale mutations and keeps attachments and command identity',t=>{
  const store=new Store(':memory:')
  t.after(()=>store.close())
  const project=store.project(process.cwd(),'Test')
  const chat=store.newConversation(project.id).id
  const other=store.newConversation(project.id).id
  const active=store.enqueue(chat,randomUUID(),'active',[]).turn
  store.state(active.id,'running')
  const requestId=randomUUID()
  const files=[{projectId:project.id,segments:['hello.md'],text:'snapshot'}]
  const send=()=>store.enqueue(chat,requestId,'initial',[],undefined,files)
  const first=send().turn
  store.controlQueue(chat,{action:'pause'})
  const second=store.enqueue(chat,randomUUID(),'second',[]).turn
  const foreign=store.enqueue(other,randomUUID(),'foreign',[]).turn
  assert.ok(second.queue?.paused)
  assert.equal(foreign.queue,undefined)
  for(const turn of [foreign,active]){
    assert.throws(()=>store.controlQueue(chat,{action:'edit',turnId:turn.id,message:'forbidden'}))
    assert.throws(()=>store.controlQueue(chat,{action:'send',turnId:turn.id}))
  }
  store.controlQueue(chat,{action:'edit',turnId:first.id,message:'updated'})
  const replay=send()
  assert.equal(replay.event,undefined)
  assert.equal(replay.turn.message,'updated')
  assert.deepEqual(replay.turn.fileAttachments,files)
  store.controlQueue(chat,{action:'send',turnId:second.id})
  assert.equal(store.queued(chat)?.id,second.id)
  assert.equal(store.queued(chat)?.queue?.next,true)
  assert.throws(()=>store.controlQueue(chat,{action:'clear',ids:[first.id,second.id]}))
  store.state(active.id,'succeeded')
  store.state(second.id,'running')
  assert.equal(store.queued(chat)?.queue?.paused,true)
  store.controlQueue(chat,{action:'clear',ids:[first.id]})
  assert.equal(store.turn(second.id).status,'running')
  assert.equal(store.turn(first.id).status,'cancelled')
  assert.equal(store.queued(chat),undefined)
  assert.equal(store.queued(other)?.id,foreign.id)
  assert.equal(store.enqueue(chat,randomUUID(),'after clear',[]).turn.queue,undefined)
})
