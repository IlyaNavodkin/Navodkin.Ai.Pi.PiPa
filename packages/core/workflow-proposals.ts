import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AGENT_PI_TOOLS, AGENT_PROJECT_TOOLS, ASK_HUMAN_CAPABILITY } from '../contracts';
import { MAX_WORKFLOW_RUN_ACTIVATIONS } from '../contracts/workflow-run';
import { isWorkflowGraph, validateWorkflowGraph, describeWorkflowIssue, type WorkflowNode } from '../contracts/workflow';
import { isWorkflowPlan, type WorkflowPlan, type WorkflowProposal, type ProposalAction } from '../contracts/workflow-proposal';
import { RequestError } from './request-error';
import type { Store } from './store';

type Scope = Pick<WorkflowProposal,'conversationId'|'projectId'|'turnId'>;
const allowed: string[] = [...AGENT_PI_TOOLS,...AGENT_PROJECT_TOOLS,ASK_HUMAN_CAPABILITY]
  .filter(t=>t!=='powershell'||process.platform==='win32');
const conflict = 'Proposal changed. Refresh the catalog and compare versions.';
const summary = (p:WorkflowProposal)=>({id:p.id,expectedVersion:p.version,...p.plan});
function invalid(index:number, reason:string): never { throw new RequestError('step'+(index+1)+': '+reason); }

export class WorkflowProposals {
  constructor(private db:DatabaseSync,private store:Store,private atomic:<T>(fn:()=>T)=>T) {
    db.exec(`CREATE TABLE IF NOT EXISTS workflow_proposals (
      id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, turn_id TEXT UNIQUE NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
      value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS proposals_chat ON workflow_proposals(conversation_id);
      CREATE TABLE IF NOT EXISTS workflow_proposal_receipts (
        proposal_id TEXT NOT NULL REFERENCES workflow_proposals(id) ON DELETE CASCADE,
        operation TEXT NOT NULL, PRIMARY KEY(proposal_id,operation));`);
  }

  list(chat:string): WorkflowProposal[] {
    return this.db.prepare(`SELECT value FROM workflow_proposals p WHERE conversation_id=?
      AND NOT EXISTS (SELECT 1 FROM chat_archived_turns a WHERE a.turn_id=p.turn_id)
      ORDER BY (SELECT max(rowid) FROM workflow_proposal_receipts WHERE proposal_id=p.id)`)
      .all(chat).map(r=>JSON.parse(String(r.value)));
  }

  private catalog() {
    return this.store.listAgents().flatMap(a=>a.revisions).filter(({settings:s})=>
      !s.mcpTools.length && !s.skillSnapshotIds?.length && s.piTools.every(t=>allowed.includes(t)))
      .map(r=>({revisionId:r.id, name:r.name, number:r.number, description:r.settings.description.slice(0,320),tools:r.settings.piTools}));
  }

  invoke(scope:Scope,name:string,callId:string,args:unknown) {
    if (!args || typeof args!=='object' || Array.isArray(args) || typeof callId!=='string' || !callId || callId.length>512)
      return {error:'Invalid arguments'};
    const all=this.list(scope.conversationId);
    if(name==='workflow_catalog'){
      const {search='',offset=0}=args as {search?:string;offset?:number};
      if(typeof search!=='string'||search.length>320||!Number.isSafeInteger(offset)||offset<0)return {error:'Invalid search or offset'};
      const items=this.catalog().filter(a=>(a.name+' '+a.description).toLowerCase().includes(search.toLowerCase()));
      const current=all.filter(p=>!p.saved).at(-1);
      return {agents:items.slice(offset,offset+20),nextOffset:offset+20<items.length?offset+20:undefined,
        tools:allowed,limits:'1–12 sequential agents. Optional final reviewers share a writer and 2–8 total drafts. User must approve tools.',
        editable:current && summary(current)};
    }
    if(name!=='workflow_propose')return {error:'Unknown tool'};
    const {id,expectedVersion,...plan}=args as Record<string,unknown>;
    const operation='pi:'+scope.turnId+':'+callId;
    const repeated=all.find(p=>this.delivered(p.id,operation));
    if(repeated)return {id:repeated.id,expectedVersion:repeated.version,validated:true,needsApproval:repeated.roles.filter(r=>r.tools.length)};
    const current=id===undefined?all.find(p=>p.turnId===scope.turnId):all.find(p=>p.id===id);
    if(current?.id!==id || current?.version!==expectedVersion || current?.saved || (id!==undefined && typeof id!=='string'))
      return {error:conflict,current:current&&!current.saved?summary(current):undefined};
    if(!isWorkflowPlan(plan))return {error:'Invalid plan. Use name (80 chars), steps (1–12), each with name (70), task (3000) and either revisionId or instructions (3000) plus optional tools.'};
    try {
      const p=this.build(current??scope,plan,current);
      this.atomic(()=>this.record(p,operation));
      return {id:p.id,expectedVersion:p.version,validated:true,needsApproval:p.roles.filter(r=>r.tools.length)};
    } catch(e) { if(e instanceof RequestError)return {error:e.message}; throw e; }
  }

  private build(scope:Scope,plan:WorkflowPlan,prior?:WorkflowProposal):WorkflowProposal {
    const catalog=this.catalog();
    const roles:WorkflowProposal['roles']=[];
    const nodes:WorkflowNode[]=[{id:'start',kind:'start',label:'Start',detail:'',position:{x:0,y:0}}];
    const firstReview=plan.steps.find(s=>s.reviewOf!==undefined);
    let reviewing=false;
    for(const [i,s] of plan.steps.entries()){
      const revision=catalog.find(a=>a.revisionId===s.revisionId);
      if(s.revisionId && !revision)invalid(i,'Revision unavailable. Choose a catalog revision or provide instructions.');
      const tools=revision?.tools??s.tools??[];
      if(tools.some(t=>!allowed.includes(t))||new Set(tools).size!==tools.length)invalid(i,'Choose distinct tools from catalog.');
      roles.push({name:revision?.name??s.name,number:revision?.number,tools});
      if(s.reviewOf!==undefined){
        if(!firstReview || s.reviewOf<1 || s.reviewOf>i || plan.steps[s.reviewOf-1].reviewOf!==undefined ||
          s.reviewOf!==firstReview.reviewOf || s.maxAttempts!==firstReview.maxAttempts || !s.maxAttempts || s.maxAttempts<2 || s.maxAttempts>8)
          invalid(i,'Use one preceding writer index (1-based) and the same maxAttempts (2–8) for all reviewers.');
        reviewing=true;
      } else if(reviewing)invalid(i,'Place all reviewers at the end.');
      nodes.push({id:'step'+(i+1),kind:'agent',label:s.name,detail:s.task,position:{x:260*(i+1),y:0},
        agentRevisionId:s.revisionId??'local-'+i,...(s.reviewOf!==undefined ? {resultFormat:'verdict' as const,
          reviewRetry:{shared:true as const,reworkNodeId:'step'+s.reviewOf,maxAttempts:s.maxAttempts!}} :
          {resultFormat:'text' as const,...(i?{previousAgentOutput:true as const}:{})})});
    }
    if(firstReview && 2+plan.steps.length+(plan.steps.length-firstReview.reviewOf!+1)*(firstReview.maxAttempts!-1)>MAX_WORKFLOW_RUN_ACTIVATIONS)
      throw new RequestError('The review loop could exceed 64 visits. Reduce maxAttempts or the number of steps.');
    nodes.push({id:'end',kind:'end',label:'Finish',detail:'',position:{x:260*nodes.length,y:0}});
    const graph={name:plan.name,nodes,edges:nodes.slice(1).map((n,i)=>({id:'edge'+i,source:nodes[i].id,target:n.id,branch:'next' as const}))};
    if(!isWorkflowGraph(graph))throw new RequestError('Invalid graph fields.');
    const issue=validateWorkflowGraph(graph,new Set(nodes.map(n=>n.agentRevisionId??'')))[0];
    if(issue)throw new RequestError(issue.code+' '+issue.nodeId+' '+describeWorkflowIssue(issue,graph));
    return {id:prior?.id??randomUUID(),projectId:scope.projectId,conversationId:scope.conversationId,turnId:scope.turnId,
      version:(prior?.version??0)+1,plan,roles,graph};
  }

  private delivered(id:string,key:string) {
    return !!this.db.prepare('SELECT 1 FROM workflow_proposal_receipts WHERE proposal_id=? AND operation=?').get(id,key);
  }
  private record(p:WorkflowProposal,key:string) {
    this.db.prepare(`INSERT INTO workflow_proposals VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value`)
      .run(p.id,p.conversationId,p.turnId,JSON.stringify(p));
    this.db.prepare('INSERT INTO workflow_proposal_receipts VALUES(?,?)').run(p.id,key);
  }

  apply(request:ProposalAction) {
    return this.atomic(()=>{
      const previous=this.list(request.conversationId).find(p=>p.id===request.id);
      if(!previous)throw new RequestError('Proposal not found.');
      const key='user:'+request.requestId;
      if(this.delivered(previous.id,key))return previous;
      if(previous.version!==request.expectedVersion || previous.saved && request.type==='workflow.proposal.edit')
        throw new RequestError(conflict);
      const p=this.build(previous,request.type==='workflow.proposal.edit'?request.plan:previous.plan,previous);
      if(request.type==='workflow.proposal.save'){
        if(p.roles.some((r,i)=>r.tools.some(t=>!request.grants.includes(i+':'+t))))
          throw new RequestError('Confirm all requested permissions first.');
        if(previous.saved){
          p.saved=previous.saved;
          p.graph=previous.graph;
          p.roles=previous.roles;
        }else{
          for(const [i,s] of p.plan.steps.entries()){
            if(s.revisionId)continue;
            const agent=this.store.saveAgent(randomUUID(),0,{name:s.name,description:s.task.slice(0,320),
              model:'default',thinking:'default',avatar:'initials',avatarTone:'fern',instructions:s.instructions!,
              piTools:p.roles[i].tools,mcpTools:[]});
            const revision=this.store.publishAgent(agent.id,agent.draftVersion).revisions[0];
            p.graph.nodes[i+1].agentRevisionId=revision.id;
            p.roles[i].number=revision.number;
          }
          const draft=this.store.saveWorkflow(randomUUID(),0,p.graph);
          p.saved={workflowId:draft.id,draftVersion:draft.draftVersion};
        }
        if(request.publish && !p.saved.revisionId){
          const def=this.store.publishWorkflow(p.saved.workflowId,p.saved.draftVersion);
          p.saved.revisionId=def.revisions.find(r=>r.draftVersion===def.draftVersion)!.id;
        }
      }
      this.record(p,key);
      return p;
    });
  }
}
