import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { Store } from '../../packages/core/store';
import type { WorkflowPlan } from '../../packages/contracts/workflow-proposal';

function fixture(t:TestContext){
  const root=mkdtempSync(join(tmpdir(),'pa-proposal-'));
  const path=join(root,'state.sqlite');
  let store=new Store(path);
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true,maxRetries:3});});
  const projectId=store.project(root,'Test').id;
  const conversationId=store.newConversation(projectId).id;
  const turnId=store.enqueue(conversationId,randomUUID(),'Create article workflow').turn.id;
  const scope={turnId,conversationId,projectId};
  const plan:WorkflowPlan={name:'Article',steps:['Research','Writer','Editor','Facts','Structure','Style'].map((name,i)=>({
    name,task:'Task '+name,instructions:'Act as '+name,...(i>=3?{reviewOf:2,maxAttempts:5}:{})}))};
  const propose=(args:unknown,key=randomUUID() as string)=>store.proposals.invoke(scope,'workflow_propose',key,args);
  return {get store(){return store;},scope,plan,propose,reopen(){store.close();store=new Store(path);}};
}

test('proposals are isolated, versioned and only materialized after operator approval',t=>{
  const {store,scope,plan,propose}=fixture(t);
  for(const s of plan.steps.slice(0,2)){
    const a=store.saveAgent(randomUUID(),0,{name:s.name,description:s.task,avatar:'initials',avatarTone:'iris',
      model:'default',thinking:'default',instructions:'private prompt',piTools:[],mcpTools:[]});
    s.revisionId=store.publishAgent(a.id,1).revisions[0].id;
    delete s.instructions;
  }
  const catalog=store.proposals.invoke(scope,'workflow_catalog','list',{});
  assert.doesNotMatch(JSON.stringify(catalog),/private prompt/);
  assert.match(JSON.stringify(catalog),/Research/);
  assert.ok('error' in propose({...plan,projectId:'other'}));
  assert.ok('error' in propose({...plan,steps:[{...plan.steps[0],tools:['write']}]}));
  assert.ok('error' in propose({...plan,steps:[{...plan.steps[0],revisionId:'missing'}]}));
  assert.ok('error' in propose({...plan,steps:[{...plan.steps[2],reviewOf:1,maxAttempts:5}]}));
  plan.steps[2].tools=['read'];
  const result=propose(plan,'first');
  assert.ok(result.validated && result.id,JSON.stringify(result));
  assert.ok('id' in propose(plan,'first'));
  const {id,expectedVersion}=result;
  assert.ok('error' in propose({...plan,id,expectedVersion:99}));
  assert.ok('validated' in propose({...plan,id,expectedVersion,name:'Revised'}));
  assert.equal(store.proposals.list(scope.conversationId).length,1);
  assert.equal(store.listAgents().length,2);
  assert.equal(store.listWorkflows().length,0);
  const save={type:'workflow.proposal.save' as const,id,conversationId:scope.conversationId,expectedVersion:2,
    grants:['2:read'],publish:false,requestId:randomUUID()};
  assert.throws(()=>store.proposals.apply({...save,conversationId:'another'}));
  assert.throws(()=>store.proposals.apply({...save,grants:[]}));
  assert.equal(store.listAgents().length,2);
  const saved=store.proposals.apply(save);
  assert.deepEqual(store.proposals.apply(save),saved);
  assert.equal(store.listAgents().length,6);
  assert.equal(store.listWorkflows()[0].revisions.length,0);
  assert.ok(saved.graph.nodes.every(n=>!n.agentRevisionId?.startsWith('local-')));
  store.saveWorkflow(saved.saved!.workflowId,1,{...saved.graph,name:'Manually changed'});
  assert.throws(()=>store.proposals.apply({...save,requestId:randomUUID(),publish:true,expectedVersion:3}));
  assert.equal(store.listAgents().length,6);
});

test('three reviewers share five author visits across reload, receiving the same current article',t=>{
  const f=fixture(t);
  const proposal=f.propose(f.plan);
  assert.ok(proposal.validated && proposal.id,JSON.stringify(proposal));
  const {conversationId,projectId}=f.scope;
  const p=f.store.proposals.apply({type:'workflow.proposal.save',conversationId,id:proposal.id,expectedVersion:1,
    publish:true,grants:[],requestId:randomUUID()});
  const run=f.store.workflowRuns.start({type:'workflow.run.start',projectId,revisionId:p.saved!.revisionId!,input:'Moon',requestId:randomUUID()});
  function step(label:string,text:string){
    let turn;
    for(let i=0;i<4&&!turn;i++)turn=f.store.workflowRuns.advance(run,()=>false)?.event?.turn;
    assert.ok(turn,JSON.stringify(f.store.workflowRuns.get(run).error));
    assert.ok(turn.message.startsWith('Task '+label),turn.message);
    f.store.append(turn.id,text);
    f.store.state(turn.id,'succeeded');
    return turn.message;
  }
  step('Research','Initial research');
  for(let n=1;n<=5;n++){
    const writer=step('Writer','Draft '+n);
    assert.match(writer,/Initial research/);
    if(n>1){
      assert.ok(writer.includes('Fix '+(n-1)),writer);
      assert.ok(writer.includes('Edited '+(n-1)));
    }
    assert.ok(step('Editor','Edited '+n).includes('Draft '+n));
    const fail=(n-1)%3;
    for(let i=0;i<=fail;i++){
      const review=step(['Facts','Structure','Style'][i],JSON.stringify({verdict:i===fail?'FAIL':'PASS',summary:'Fix '+n,
        findings:i===fail?[{severity:'low',description:'Fix '+n}]:[],artifacts:[]}));
      assert.ok(review.includes('Edited '+n),review);
      assert.ok(review.includes('"round":'+n),review);
    }
    f.store.workflowRuns.advance(run,()=>false);
    if(n===2)f.reopen();
  }
  const result=f.store.workflowRuns.get(run);
  assert.equal(result.status,'failed');
  assert.match(result.error!,/Лимит попыток исчерпан/);
  assert.equal(result.activations.filter(a=>a.nodeId==='step2').length,5);
});
