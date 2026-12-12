import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {Core} from '../../packages/core/core.ts'
import {ASK_HUMAN_CAPABILITY} from '../../packages/contracts/index.ts'
import {NoticeQueue,defaultNotices,validNoticePrefs,noticeLabel} from '../../packages/contracts/notices.ts'

test('R9 notice queue is preference-gated before UI readiness, idempotent and private',()=>{
  const output=[],q=new NoticeQueue((n,prefs)=>output.push([n,prefs]))
  const n={scope:'chat',eventId:'ev',kind:'questions',targetId:'private-chat',projectId:'private-project'}
  q.receive(n);q.receive(n);assert.equal(output.length,0)
  q.configure({...defaultNotices,body:'SHOULD NOT ACCEPT'});assert.equal(output.length,0)
  q.configure({...defaultNotices,sound:false});assert.equal(output.length,1);assert.equal(output[0][1].sound,false)
  q.configure({...defaultNotices,completed:false});q.receive({...n,kind:'completed'});q.receive(n);assert.equal(output.length,1)
  q.receive({...n,kind:'questions',eventId:'next'});assert.equal(output.length,2)
  assert.ok(!validNoticePrefs({...defaultNotices,system:'yes'}))
  for(const lang of ['ru','en'])assert.doesNotMatch(noticeLabel({...n,question:'secret'},lang),/secret|private|ev/)
})
test('R9 live SDK offer notifies exactly once; successful end is announced after commit; restart does not announce history',{timeout:5000},async()=>{
  const root=mkdtempSync(join(tmpdir(),'Pi Pa notifications ')),events=[]
  const q=Promise.withResolvers(),done=Promise.withResolvers(),reply=Promise.withResolvers(),end=Promise.withResolvers()
  const onNotice=n=>{events.push(n);if(n.kind==='questions')q.resolve(n);else done.resolve(n)}
  const boot=()=>new Core(root,async({onHumanQuestion})=>({
    async prompt(){for(const toolCallId of ['id','repeated']){
      onHumanQuestion({toolCallId,question:'SECRET_QUESTION',timeoutMs:4000,completion:reply.promise,respond(){reply.resolve('answered');return true}})
    }return end.promise},async abort(){end.resolve({status:'cancelled'})},async close(){end.resolve({status:'cancelled'})},
  }),()=>{},undefined,undefined,undefined,undefined,undefined,undefined,onNotice)
  let core=boot()
  try{
    const p=await core.handle({type:'project.create',root}),id=randomUUID()
    await core.handle({type:'agent.save',id,expectedVersion:0,settings:{name:'SECRET_AGENT',description:'',avatar:'grid',avatarTone:'iris',
      model:'default',thinking:'default',instructions:'',piTools:['read',ASK_HUMAN_CAPABILITY],mcpTools:[]}})
    const agentRevisionId=(await core.handle({type:'agent.publish',id,expectedVersion:1})).revisions[0].id
    const c=await core.handle({type:'conversation.create',projectId:p.id,agentRevisionId})
    const turn=await core.handle({type:'turn.send',conversationId:c.id,message:'SECRET_CONTENT',requestId:randomUUID()})
    const notice=await q.promise
    const question=(await core.handle({type:'human.questions.list'})).questions[0]
    assert.equal(notice.eventId,question.id);assert.equal(notice.targetId,c.id);assert.equal(events.length,1)
    await core.handle({type:'human.question.decide',conversationId:c.id,questionId:question.id,expectedVersion:question.version,requestId:randomUUID(),decision:{kind:'answer',text:'SECRET_REPLY'}})
    end.resolve({status:'succeeded'})
    const completed=await done.promise
    assert.equal(completed.eventId,turn.id);assert.equal(completed.scope,'chat');assert.equal(completed.kind,'completed')
    assert.equal((await core.handle({type:'snapshot',conversationId:c.id})).turns[0].status,'succeeded')
    assert.doesNotMatch(JSON.stringify(events),/SECRET_|questionId|toolCallId/)
    await core.close();core=boot()
    await core.handle({type:'snapshot',conversationId:c.id});assert.equal(events.length,2)
  }finally{end.resolve({status:'cancelled'});reply.resolve('unknown');await core.close();rmSync(root,{recursive:true,force:true})}
})
