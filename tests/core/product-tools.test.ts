import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../../packages/core/store';
import {invokeProductTool} from '../../packages/core/product-tools';
import {productGuides,productTools} from '../../packages/contracts/product-tools';

function fixture(t:TestContext){
  const base=mkdtempSync(join(tmpdir(),'pa-product-'));
  const root=join(base,'project');
  mkdirSync(root);
  const store=new Store(join(base,'state.sqlite'));
  t.after(()=>{store.close();rmSync(base,{recursive:true,force:true,maxRetries:3});});
  const projectId=store.project(root,'Test project').id;
  const conversationId=store.newConversation(projectId).id;
  const turnId=store.enqueue(conversationId,randomUUID(),'Help').turn.id;
  const scope={projectId,conversationId,turnId};
  const controller=new AbortController();
  const context={store,scope,access:{agents:true,workflows:true,workspace:true,capture:true},signal:controller.signal,
    skills:async()=>[{id:'abc',name:'sample',description:'UI',source:'project-pi' as const}],recent:()=>['PI-101' as const]};
  async function call(name:string,action:string,fields:object={},key=randomUUID() as string){
    return JSON.parse(JSON.stringify(await invokeProductTool(context,name,key,{action,...fields})));
  }
  return {store,scope,context,root,call,controller};
}

test('product capability discovery and all seven lazy guides are scoped, without profile paths',async t=>{
  const {call,context,root,controller}=fixture(t);
  const list=await call('pipa_capabilities','list');
  assert.deepEqual(Object.keys(list.operations),productTools);
  assert.deepEqual(list.guides,productGuides);
  assert.equal(list.guides.length,7);
  for(const topic of productGuides){
    const guide=await call('pipa_capabilities','guide',{topic});
    assert.ok(guide.text.includes('name: '+topic+'\n'));
    assert.ok(guide.text.length>200);
  }
  assert.ok((await call('pipa_capabilities','guide',{topic:'../secrets'})).error);
  assert.ok((await call('pipa_projects','current',{projectId:'other'})).error);
  assert.equal((await call('pipa_projects','current')).title,'Test project');
  assert.equal((await call('pipa_settings','get')).mode,'work');
  assert.equal((await call('pipa_diagnostics','recent')).recent[0].code,'PI-101');
  assert.equal((await call('pipa_skills','list',{search:'ui'})).items.length,1);
  assert.equal((await call('pipa_skills','get',{candidateId:'abc'})).name,'sample');
  for(const [name,ops] of Object.entries(list.operations)){
    assert.ok((await call(name,'delete')).error);
    const value=await call(name,(ops as string[])[0]);
    assert.ok(!JSON.stringify(value).includes(JSON.stringify(root).slice(1,-1)));
  }
  context.access={workspace:false,agents:false,workflows:true,capture:false};
  assert.deepEqual(Object.keys((await call('pipa_capabilities','list')).operations),['pipa_capabilities','pipa_workflows']);
  assert.ok((await call('pipa_agents','propose')).error);
  assert.ok((await call('pipa_runs','start')).error);
  assert.ok((await call('workflow_propose','propose')).error);
  controller.abort();
  assert.ok((await call('pipa_workflows','list')).error);
});

test('artifact snapshots require permission and matching hash, are project scoped and idempotent',async t=>{
  const {store,root,call,scope,context}=fixture(t);
  const file=join(root,'draft.md');
  const segments=['draft.md'];
  writeFileSync(file,'# Test');
  const preview=await call('pipa_artifacts','preview',{segments});
  assert.equal(preview.status,'ready');
  assert.ok((await call('pipa_artifacts','preview',{segments:['..','state.sqlite']})).error);
  const params={segments,expectedSha256:preview.file.sha256};
  context.access.capture=false;
  assert.ok((await call('pipa_artifacts','capture',params)).error);
  context.access.capture=true;
  writeFileSync(file,'Different');
  assert.notEqual((await call('pipa_artifacts','capture',params)).status,'stored');
  writeFileSync(file,'# Test');
  const saved=await call('pipa_artifacts','capture',params,'capture-1');
  assert.equal(saved.status,'stored');
  assert.deepEqual(await call('pipa_artifacts','capture',params,'capture-1'),saved);
  assert.equal((await call('pipa_artifacts','list')).artifacts.length,1);
  const artifactId=saved.artifact.id;
  assert.equal((await call('pipa_artifacts','read',{artifactId})).text,'# Test');
  const other=join(root,'other');
  mkdirSync(other);
  scope.projectId=store.project(other,'Another').id;
  assert.ok((await call('pipa_artifacts','read',{artifactId})).error);
});

test('a pinned launch request never runs before confirmation and exposes only this project’s runs',async t=>{
  const {call,scope,store,root}=fixture(t);
  const agent=store.saveAgent(randomUUID(),0,{name:'Writer',description:'Drafts',instructions:'private prompt',model:'default',
    thinking:'default',piTools:[],mcpTools:[],avatar:'initials',avatarTone:'iris'});
  const revision=store.publishAgent(agent.id,agent.draftVersion).revisions[0];
  const info=await call('pipa_agents','get',{revisionId:revision.id});
  assert.equal(info.name,'Writer');
  assert.ok(!JSON.stringify(info).includes('private prompt'));
  const {proposalGraph}=await import('../../packages/contracts/workflow-proposal.js');
  const graph=proposalGraph({name:'Article',steps:[{name:'Draft',revisionId:revision.id,task:'Write'}]});
  const draft=store.saveWorkflow(randomUUID(),0,graph);
  const published=store.publishWorkflow(draft.id,draft.draftVersion);
  const revisionId=published.revisions[0].id;
  assert.equal((await call('pipa_workflows','get',{workflowId:draft.id})).revisions[0].revisionId,revisionId);
  assert.equal((await call('pipa_workflows','list')).workflows[0].revisionId,revisionId);
  const params={revisionId,input:'Space'};
  assert.ok((await call('pipa_runs','start',{...params,projectId:'foreign'})).error);
  const first=await call('pipa_runs','start',params,'launch');
  assert.equal(first.outcome,'awaiting_confirmation');
  assert.deepEqual(await call('pipa_runs','start',params,'launch'),first);
  assert.ok((await call('pipa_runs','start',{...params,input:'other'},'launch')).error);
  assert.equal(store.proposals.suggestions(scope.conversationId).length,1);
  assert.equal(store.workflowRuns.list().length,0);
  const runId=store.workflowRuns.start({type:'workflow.run.start',projectId:scope.projectId,...params,requestId:randomUUID()});
  assert.equal((await call('pipa_runs','list')).items[0].runId,runId);
  assert.equal((await call('pipa_runs','get',{runId})).revisionId,revisionId);
  const other=join(root,'other');
  mkdirSync(other);
  scope.projectId=store.project(other,'Another').id;
  assert.ok((await call('pipa_runs','get',{runId})).error);
  assert.equal((await call('pipa_runs','list')).items.length,0);
});
