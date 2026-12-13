import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AGENT_PI_TOOLS, AGENT_PROJECT_TOOLS, ASK_HUMAN_CAPABILITY } from '../contracts';
import { MAX_WORKFLOW_RUN_ACTIVATIONS } from '../contracts/workflow-run';
import { isWorkflowGraph, validateWorkflowGraph, describeWorkflowIssue, type WorkflowGraph } from '../contracts/workflow';
import { workflowPiTools, proposalRestriction } from '../contracts/workflow-tools';
import { confirmsAgents, isAgentBatch, proposalGraph, type AgentProposal, type ChatProposal, type ChatSuggestion, type RunProposal, type ProposedAgent, type AgentApproval, isWorkflowPlan, type WorkflowPlan, type WorkflowProposal, type ProposalAction } from '../contracts/workflow-proposal';
import { RequestError } from './request-error';
import type { Store } from './store';

type Scope = Pick<WorkflowProposal,'conversationId'|'projectId'|'turnId'>;
const allowed: string[] = [...AGENT_PI_TOOLS,...AGENT_PROJECT_TOOLS,ASK_HUMAN_CAPABILITY]
  .filter(t=>t!=='powershell'||process.platform==='win32');
const conflict = 'Proposal changed. Refresh the catalog and compare versions.';
const pending = (p:ChatProposal)=>p.kind==='agents'?!p.published:!p.saved;
const summary = (p:ChatProposal)=>({id:p.id,expectedVersion:p.version,...(p.kind==='agents'?{agents:p.agents}:p.plan)});
const validated = (p:ChatProposal)=>({id:p.id,expectedVersion:p.version,validated:true,
  needsApproval:(p.kind==='agents'?p.agents:p.roles).filter(r=>r.tools?.length).map(r=>({name:r.name,tools:r.tools}))});
type Design = {agents:boolean;workflows:boolean};

function route(graph:WorkflowGraph){
  const steps=graph.nodes.filter(n=>n.kind==='agent');
  const linear=steps.length && steps.length<=12 && graph.nodes.length===steps.length+2 &&
    graph.nodes[0].kind==='start' && graph.nodes.at(-1)?.kind==='end' && graph.edges.length===steps.length+1 &&
    graph.nodes.slice(1).every((n,i)=>graph.edges.some(e=>e.source===graph.nodes[i].id&&e.target===n.id&&e.branch==='next')) &&
    steps.every((n,i)=>!n.browser && !n.reviewPolicy && n.agentRevisionId && (n.reviewRetry?
      n.reviewRetry.shared && n.resultFormat==='verdict' : (!n.resultFormat||n.resultFormat==='text') && !!n.previousAgentOutput===(i>0)));
  if(!linear)return {editorRequired:true};
  return {steps:steps.map(n=>({name:n.label,task:n.detail,revisionId:n.agentRevisionId,
    ...(n.reviewRetry?{reviewOf:steps.findIndex(s=>s.id===n.reviewRetry!.reworkNodeId)+1,maxAttempts:n.reviewRetry.maxAttempts}:{})}))};
}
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

  list(chat:string): ChatProposal[] {
    return this.suggestions(chat).filter((p):p is ChatProposal=>p.kind!=='run');
  }

  suggestRun(scope:Scope,callId:string,revisionId:string,input:string){
    const revision=this.store.workflowRevision(revisionId);
    const key='pi:'+scope.turnId+':'+callId;
    const existing=this.suggestions(scope.conversationId).find(p=>p.turnId===scope.turnId);
    if(existing){
      if(existing.kind!=='run'||!this.delivered(existing.id,key)||existing.revisionId!==revisionId||existing.input!==input)
        return {error:'Use a separate turn for a new run request.'};
      return {outcome:'awaiting_confirmation',proposalId:existing.id};
    }
    const p:RunProposal={...scope,id:randomUUID(),kind:'run',name:revision.name,number:revision.number,revisionId,input,version:1};
    this.atomic(()=>this.record(p,key));
    return {outcome:'awaiting_confirmation',proposalId:p.id};
  }

  suggestions(chat:string): ChatSuggestion[] {
    return this.db.prepare(`SELECT value FROM workflow_proposals p WHERE conversation_id=?
      AND NOT EXISTS (SELECT 1 FROM chat_archived_turns a WHERE a.turn_id=p.turn_id)
      ORDER BY (SELECT max(rowid) FROM workflow_proposal_receipts WHERE proposal_id=p.id)`)
      .all(chat).map(r=>JSON.parse(String(r.value)));
  }

  catalog(agents=this.store.listAgents()) {
    return agents.flatMap(a=>[...a.revisions].reverse()).map(r=>({revisionId:r.id, name:r.name, number:r.number,
      description:r.settings.description.slice(0,320),tools:workflowPiTools(r.settings),chatTools:r.settings.piTools,
      skills:r.settings.skillSnapshotIds?.length??0,mcpTools:r.settings.mcpTools.length,
      unavailable:proposalRestriction(r.settings,process.platform==='win32')}));
  }

  private lookup(args:object,all:ChatProposal[],design:Design) {
    const {search='',offset=0,proposalId,workflowId}=args as {search?:string;offset?:number;proposalId?:string;workflowId?:string};
    if(typeof search!=='string'||search.length>320||!Number.isSafeInteger(offset)||offset<0)return {error:'Invalid search or offset'};
    const terms=search.toLowerCase().trim().split(/\s+/);
    const matches=(a:{name:string;description?:string})=>terms.every(t=>(a.name+' '+(a.description??'')).toLowerCase().includes(t));
    const definitions=this.store.listAgents();
    const agents=this.catalog(definitions).filter(matches);
    const drafts=definitions.filter(a=>!a.revisions.some(r=>r.draftVersion===a.draftVersion))
      .map(a=>({name:a.draft.name,description:a.draft.description.slice(0,320)})).filter(matches);
    const graphs=this.store.listWorkflows();
    const workflow=graphs.find(w=>w.id===workflowId);
    if(workflowId!==undefined&&!workflow)return {error:'Workflow not found'};
    const workflows=graphs.map(w=>({workflowId:w.id,name:w.draft.name,version:w.revisions.at(-1)?.number,revisionId:w.revisions.at(-1)?.id,
      draft:!w.revisions.some(r=>r.draftVersion===w.draftVersion),route:w.draft.nodes.map(n=>n.label)})).filter(matches);
    const open=all.filter(p=>pending(p)&&(p.kind==='agents'?design.agents:design.workflows));
    const selected=open.filter(p=>proposalId===undefined||p.id===proposalId);
    if(proposalId!==undefined&&!selected.length)return {error:'No such editable proposal in this chat'};
    const current=selected.findLast(p=>p.kind!=='agents');
    const batch=selected.findLast(p=>p.kind==='agents');
    const page=<T,>(rows:T[])=>rows.slice(offset,offset+20);
    return {agents:page(agents),draftAgents:page(drafts),workflows:page(workflows),
      nextOffset:offset+20<Math.max(agents.length,drafts.length,workflows.length)?offset+20:undefined,
      workflow:workflow&&{name:workflow.draft.name,revisions:workflow.revisions.map(r=>({name:r.name,revisionId:r.id,number:r.number})),...route(workflow.draft)},
      proposals:open.map(p=>({id:p.id,name:p.kind==='agents'?p.agents.map(a=>a.name).join(', '):p.plan.name,kind:p.kind??'workflow'})),
      tools:allowed,limits:'1–12 sequential agents. Optional final reviewers share a writer and 2–8 total drafts. User must approve tools. Only published revisions without unavailable can be reused.',
      editable:current&&summary(current),editableAgents:batch&&summary(batch)};
  }

  invoke(scope:Scope,name:'catalog'|'agents'|'workflow',callId:string,args:unknown,design:Design={agents:true,workflows:true}) {
    if (!args || typeof args!=='object' || Array.isArray(args) || typeof callId!=='string' || !callId || callId.length>512)
      return {error:'Invalid arguments'};
    if(!design.agents&&!design.workflows)return {error:'Design disabled'};
    const all=this.list(scope.conversationId);
    if(name==='catalog')return this.lookup(args,all,design);
    if(this.suggestions(scope.conversationId).some(p=>p.turnId===scope.turnId&&p.kind==='run'))return {error:'This turn already has a run request.'};
    const batch=name==='agents';
    if(!(batch&&design.agents || name==='workflow'&&design.workflows))return {error:'Tool unavailable'};
    const {id,expectedVersion,...plan}=args as Record<string,unknown>;
    const operation='pi:'+scope.turnId+':'+callId;
    const repeated=all.find(p=>this.delivered(p.id,operation));
    if(repeated)return validated(repeated);
    const current=id===undefined?all.find(p=>p.turnId===scope.turnId):all.find(p=>p.id===id);
    if(batch&&all.some(p=>p.turnId===scope.turnId&&p.id!==id))return {error:'Use the editable proposal id and expectedVersion.'};
    if(current && (current.kind==='agents')!==batch)return {error:'Make separate proposals in separate turns.'};
    if(current?.id!==id || current?.version!==expectedVersion || current && !pending(current) || (id!==undefined && typeof id!=='string'))
      return {error:conflict,current:current&&pending(current)?summary(current):undefined};
    try {
      let p:ChatProposal;
      if(batch){
        if(Object.keys(plan).length!==1||!isAgentBatch(plan.agents))return {error:'Provide 1–12 distinct agents with name, description, instructions and optional tools.'};
        this.checkAgents(plan.agents);
        p={...scope,id:current?.id??randomUUID(),version:(current?.version??0)+1,kind:'agents',agents:plan.agents};
      }else{
        if(current?.kind==='agents'||!isWorkflowPlan(plan))return {error:'Each step needs name and task and either revisionId or instructions plus optional tools.'};
        p=this.build(current??scope,plan,current);
      }
      this.atomic(()=>this.record(p,operation));
      return validated(p);
    } catch(e) { if(e instanceof RequestError)return {error:e.message}; throw e; }
  }

  private checkAgents(agents:ProposedAgent[]){
    const names=new Set(this.store.listAgents().flatMap(a=>[a.name,...a.revisions.map(r=>r.name)]).map(name=>name.trim().toLowerCase()));
    for(const a of agents){
      if(names.has(a.name.trim().toLowerCase()))throw new RequestError('Agent already exists: '+a.name);
      if(a.tools?.some(t=>!allowed.includes(t)))throw new RequestError('Choose tools from catalog.');
    }
  }

  private createAgent({name,description,instructions,tools=[]}:ProposedAgent){
    const agent=this.store.saveAgent(randomUUID(),0,{name,description,instructions,model:'default',thinking:'default',
      avatar:'initials',avatarTone:'fern',piTools:tools,mcpTools:[]});
    const revision=this.store.publishAgent(agent.id,agent.draftVersion).revisions[0];
    return {id:agent.id,revisionId:revision.id,number:revision.number};
  }

  publishAgents(conversationId:string,approval:AgentApproval,requestId:string,message:string){
    return this.atomic(()=>{
      const previous=this.list(conversationId).findLast(p=>p.kind==='agents');
      if(previous?.kind!=='agents'||previous.id!==approval.id)throw new RequestError(conflict);
      const key='user:'+requestId;
      if(this.delivered(previous.id,key))return previous;
      if(!confirmsAgents(message,previous.agents.length))throw new RequestError('Подтвердите весь набор сообщением «Сохрани агентов».');
      if(previous.published||previous.version!==approval.expectedVersion)throw new RequestError(conflict);
      this.checkAgents(previous.agents);
      const p:AgentProposal={...previous,version:previous.version+1,published:previous.agents.map(a=>this.createAgent(a))};
      this.record(p,key);
      return p;
    });
  }

  private build(scope:Scope,plan:WorkflowPlan,prior?:WorkflowProposal):WorkflowProposal {
    const catalog=this.catalog();
    const roles:WorkflowProposal['roles']=[];
    const firstReview=plan.steps.find(s=>s.reviewOf!==undefined);
    let reviewing=false;
    for(const [i,s] of plan.steps.entries()){
      const revision=catalog.find(a=>a.revisionId===s.revisionId);
      if(s.revisionId && (!revision||revision.unavailable))invalid(i,'Revision unavailable. Choose a catalog revision or provide instructions.');
      const tools=revision?.tools??s.tools??[];
      if(tools.some(t=>!allowed.includes(t))||new Set(tools).size!==tools.length)invalid(i,'Choose distinct tools from catalog.');
      roles.push({name:revision?.name??s.name,number:revision?.number,tools});
      if(s.reviewOf!==undefined){
        if(!firstReview || s.reviewOf<1 || s.reviewOf>i || plan.steps[s.reviewOf-1].reviewOf!==undefined ||
          s.reviewOf!==firstReview.reviewOf || s.maxAttempts!==firstReview.maxAttempts || !s.maxAttempts || s.maxAttempts<2 || s.maxAttempts>8)
          invalid(i,'Use one preceding writer index (1-based) and the same maxAttempts (2–8) for all reviewers.');
        reviewing=true;
      } else if(reviewing)invalid(i,'Place all reviewers at the end.');
    }
    if(firstReview && 2+plan.steps.length+(plan.steps.length-firstReview.reviewOf!+1)*(firstReview.maxAttempts!-1)>MAX_WORKFLOW_RUN_ACTIVATIONS)
      throw new RequestError('The review loop could exceed 64 visits. Reduce maxAttempts or the number of steps.');
    const graph=proposalGraph(plan);
    if(!isWorkflowGraph(graph))throw new RequestError('Invalid graph fields.');
    const issue=validateWorkflowGraph(graph,new Set(graph.nodes.map(n=>n.agentRevisionId??'')))[0];
    if(issue)throw new RequestError(issue.code+' '+issue.nodeId+' '+describeWorkflowIssue(issue,graph));
    return {id:prior?.id??randomUUID(),projectId:scope.projectId,conversationId:scope.conversationId,turnId:scope.turnId,
      version:(prior?.version??0)+1,plan,roles,graph};
  }

  private delivered(id:string,key:string) {
    return !!this.db.prepare('SELECT 1 FROM workflow_proposal_receipts WHERE proposal_id=? AND operation=?').get(id,key);
  }
  private record(p:ChatSuggestion,key:string) {
    this.db.prepare(`INSERT INTO workflow_proposals VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value,turn_id=excluded.turn_id`)
      .run(p.id,p.conversationId,p.turnId,JSON.stringify(p));
    this.db.prepare('INSERT INTO workflow_proposal_receipts VALUES(?,?)').run(p.id,key);
  }

  apply(request:ProposalAction) {
    return this.atomic(()=>{
      const previous=this.list(request.conversationId).find(p=>p.id===request.id);
      if(!previous||previous.kind==='agents')throw new RequestError('Proposal not found.');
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
            const revision=this.createAgent({name:s.name,description:s.task.slice(0,320),instructions:s.instructions!,tools:[...p.roles[i].tools]});
            p.graph.nodes[i+1].agentRevisionId=revision.revisionId;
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
