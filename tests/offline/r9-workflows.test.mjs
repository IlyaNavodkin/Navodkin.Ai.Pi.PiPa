import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {Store} from '../../packages/core/store.ts'
import {Core} from '../../packages/core/core.ts'
import {arrange,optionalSources,GraphHistory,mergeCatalog} from '../../apps/desktop/renderer/workflows/workflow-plan.ts'

const node=(kind,id=kind,extra={})=>({kind,id,label:id,position:{x:0,y:0},detail:'',...extra})
const edge=(source,target,branch='next')=>({id:source+'-'+branch,source,target,branch})
const graph={name:'Approval',nodes:[node('start'),node('approval','approval',{detail:'Review?'}),node('end')],
  edges:[edge('start','approval'),edge('approval','end','approve'),edge('approval','end','reject')]}
function stored(t){
  const root=mkdtempSync(join(tmpdir(),'Pi Pa R9 wf ')),path=join(root,'state.sqlite')
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const s=new Store(path),projectId=s.project(root,'p').id
  const publish=(g=graph)=>{const id=randomUUID();s.saveWorkflow(id,0,g);return s.publishWorkflow(id,1).revisions[0].id}
  const request=revisionId=>({type:'workflow.run.start',projectId,revisionId,requestId:randomUUID(),input:'test'})
  return {s,root,path,projectId,publish,request}
}
test('R9 preflight detects a bypass without running the graph and layout terminates with cycles and disconnected nodes',()=>{
  const predicate={source:{type:'agent_output',nodeId:'agent'},operator:'equals',value:'ok'}
  const g={name:'branch',nodes:[node('start'),node('agent'),node('condition','if'),node('check','test',{predicate}),node('end'),node('end','detached')],
    edges:[edge('start','if'),edge('if','agent','yes'),edge('if','test','no'),edge('agent','test'),edge('test','if','fail'),edge('test','end','pass')]}
  const laid=arrange(g)
  assert.equal(new Set(laid.nodes.map(n=>n.position.x+':'+n.position.y)).size,g.nodes.length)
  assert.deepEqual(laid.edges,g.edges);assert.deepEqual(arrange(laid),laid);assert.equal(g.nodes[1].position.x,0)
  assert.deepEqual(optionalSources(g).map(x=>[x.node.id,x.agent.id,x.fallback]),[['test','agent','block']])
  assert.deepEqual(optionalSources({...g,edges:g.edges.filter(e=>e.branch!=='no')}),[])
})
test('R9 coalesces one drag, preserves undo/redo, invalidates future after a fork and ignores stale refreshes',()=>{
  const h=new GraphHistory(),next={...graph,name:'moved'},final={...graph,name:'moved more'}
  h.push(graph,'drag',1);h.push(next,'drag',2)
  assert.equal(h.step('undo',final),graph);assert.equal(h.canUndo,false)
  assert.equal(h.step('redo',graph),final);assert.equal(h.step('undo',final),graph)
  h.push(graph,'name');assert.equal(h.canRedo,false)
  for(let i=0;i<70;i++)h.push({...graph,name:String(i)})
  let count=0;while(h.step('undo',final))count++;assert.equal(count,48)
  const newer={id:'same',draftVersion:3,revisions:[1,2]}
  assert.deepEqual(mergeCatalog([{...newer,draftVersion:2},{id:'new',draftVersion:1,revisions:[]}],[newer]).map(x=>[x.id,x.draftVersion]),[['same',3],['new',1]])
})
test('R9 restart isolates a changed published revision; unaffected approval runs reach their gate, no SDK or automatic replay',async t=>{
  const f=stored(t),bad=f.publish({...graph,name:'bad'}),good=f.publish(),start=f.request(bad)
  const broken=f.s.workflowRuns.start(start),normal=f.s.workflowRuns.start(f.request(good));f.s.close()
  const db=new DatabaseSync(f.path);db.prepare("UPDATE workflow_revisions SET graph=json_set(graph,'$.name','changed') WHERE id=?").run(bad);db.close()
  let opens=0
  const boot=()=>new Core(f.root,async()=>{opens++;throw Error('no dispatch')},()=>{})
  let core=boot()
  try{
    const read=id=>core.handle({type:'workflow.run.get',runId:id})
    const fenced=await read(broken)
    assert.equal(fenced.status,'interrupted');assert.match(fenced.error,/WF-403/);assert.equal(fenced.activations.length,0)
    assert.equal((await read(normal)).status,'waiting_approval')
    assert.equal((await core.handle(start)).id,broken)
    await assert.rejects(core.handle(f.request(bad)),/WF-403/)
    assert.ok((await core.handle({type:'logs.read',projectId:f.projectId})).entries.some(e=>e.code==='WF-403'))
    assert.ok((await core.handle({type:'recovery.list'})).items.some(i=>i.runId===broken))
    await core.close();core=boot()
    assert.equal((await read(broken)).status,'interrupted');assert.equal(opens,0)
  }finally{await core.close()}
})
test('R9 interrupted or already-applied browser effects make a failed step ineligible for generic retry',async t=>{
  const f=stored(t),aid=randomUUID()
  f.s.saveAgent(aid,0,{name:'Check',description:'',avatar:'grid',avatarTone:'iris',model:'default',thinking:'default',instructions:'',piTools:['read'],mcpTools:[]})
  const agentRevisionId=f.s.publishAgent(aid,1).revisions[0].id
  const id=f.publish({name:'Verify',nodes:[node('start'),node('agent','agent',{agentRevisionId,detail:'read',resultFormat:'text'}),node('end')],
    edges:[edge('start','agent'),edge('agent','end')]})
  const run=f.s.workflowRuns.start(f.request(id)),step=f.s.workflowRuns.advance(run,()=>false),turn=step.event.turn
  f.s.state(turn.id,'running');f.s.intent(turn.id);f.s.state(turn.id,'failed','fixture failed')
  f.s.workflowRuns.advance(run,()=>false)
  const activation=f.s.workflowRuns.get(run).activations.find(a=>a.kind==='agent')
  assert.equal(activation.canRetry,true)
  const db=new DatabaseSync(f.path)
  try{
    const action=randomUUID()
    db.prepare("INSERT INTO browser_actions(id,turn_id,kind,document_id,argument_hash,state) VALUES(?,?,'click',?,?,'applied')").run(action,turn.id,randomUUID(),'a'.repeat(64))
    for(const state of ['applied','unknown','dispatched']){
      db.prepare('UPDATE browser_actions SET state=? WHERE id=?').run(state,action)
      assert.equal(f.s.workflowRuns.get(run).activations.find(a=>a.kind==='agent').canRetry,undefined)
      assert.throws(()=>f.s.workflowRuns.retry({runId:run,activationId:activation.id,requestId:randomUUID(),expectedAttempt:1}),/повтор/)
    }
    assert.equal(db.prepare('SELECT count(*) n FROM workflow_attempts').get().n,1)
  }finally{db.close();f.s.close()}
})
