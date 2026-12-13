import type { WorkflowGraph } from './workflow';

export interface ProposalStep {
  name: string;
  task: string;
  revisionId?: string;
  instructions?: string;
  tools?: string[];
  reviewOf?: number;
  maxAttempts?: number;
}
export interface WorkflowPlan {
  name: string;
  inputHint?: string;
  steps: ProposalStep[];
}
export interface ProposedAgent {
  name:string;
  description:string;
  instructions:string;
  tools?:string[];
}
export interface AgentProposal {
  kind:'agents';
  id:string;
  conversationId:string;
  projectId:string;
  turnId:string;
  version:number;
  agents:ProposedAgent[];
  published?:{id:string;revisionId:string;number:number}[];
}
export interface RunProposal {
  kind:'run';
  id:string;
  conversationId:string;
  projectId:string;
  turnId:string;
  version:number;
  name:string;
  number:number;
  revisionId:string;
  input:string;
}
export type ChatProposal = WorkflowProposal | AgentProposal;
export type ChatSuggestion = ChatProposal | RunProposal;
export interface WorkflowProposal {
  kind?:'workflow';
  id: string;
  conversationId: string;
  projectId: string;
  turnId: string;
  version: number;
  plan: WorkflowPlan;
  graph: WorkflowGraph;
  roles: { name: string; tools: readonly string[]; number?: number }[];
  saved?: { workflowId: string; draftVersion: number; revisionId?: string };
}
export type ProposalAction = { conversationId:string; id:string; expectedVersion:number; requestId:string } & (
  {type:'workflow.proposal.edit'; plan:WorkflowPlan} |
  {type:'workflow.proposal.save'; publish:boolean; grants:string[]}
);
export interface AgentApproval {id:string;expectedVersion:number}
export function confirmsAgents(message:string, count=1) {
  const text=message.trim();
  return /^(сохрани агентов|save agents)[.!]?$/iu.test(text) ||
    (count===1 && /^(сохрани агента|save agent)[.!]?$/iu.test(text));
}
export function isAgentApproval(v:unknown):v is AgentApproval {
  return object(v)&&keys(v,['id','expectedVersion'])&&str(v.id,128)&&Number.isSafeInteger(v.expectedVersion);
}
export type ProposalRequest = ProposalAction | {type:'workflow.proposal.list';conversationId:string};

const str = (v:unknown, max:number): v is string => typeof v === 'string' && v.length <= max && !!v.trim();
const object = (v:unknown): v is Record<string,unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const keys = (v:Record<string,unknown>, allowed:string[]) => Object.keys(v).every(key=>allowed.includes(key));
export function isAgentBatch(value:unknown):value is ProposedAgent[] {
  return Array.isArray(value) && value.length>=1 && value.length<=12 &&
    value.every(a=>object(a) && keys(a,['name','description','instructions','tools']) &&
      str(a.name,80) && str(a.description,320) && str(a.instructions,8192) &&
      (a.tools===undefined || (Array.isArray(a.tools) && a.tools.length<=8 && a.tools.every(t=>str(t,32)) &&
        new Set(a.tools).size===a.tools.length))) &&
    new Set(value.map(a=>a.name.trim().toLowerCase())).size===value.length;
}
export function isWorkflowPlan(v:unknown): v is WorkflowPlan {
  return object(v) && keys(v,['name','inputHint','steps']) && str(v.name,80) &&
    (v.inputHint === undefined || str(v.inputHint,320)) && Array.isArray(v.steps) && v.steps.length > 0 && v.steps.length <= 12 &&
    v.steps.every(s => object(s) && keys(s,['name','task','revisionId','instructions','tools','reviewOf','maxAttempts']) &&
      str(s.name,70) && str(s.task,3000) &&
      (s.revisionId !== undefined ? str(s.revisionId,128) && s.instructions === undefined && s.tools === undefined :
        str(s.instructions,3000) && (s.tools === undefined || (Array.isArray(s.tools) && s.tools.length<=8 && s.tools.every(t=>str(t,32))))) &&
      (s.reviewOf === undefined ? s.maxAttempts === undefined : Number.isSafeInteger(s.reviewOf) && Number.isSafeInteger(s.maxAttempts)));
}
export function isProposalRequest(v:unknown): v is ProposalRequest {
  return object(v) && str(v.conversationId,128) && (v.type==='workflow.proposal.list' ||
    (str(v.id,128) && str(v.requestId,128) && Number.isSafeInteger(v.expectedVersion) &&
      (v.type==='workflow.proposal.edit' ? isWorkflowPlan(v.plan) : v.type==='workflow.proposal.save' && typeof v.publish==='boolean' &&
        Array.isArray(v.grants) && v.grants.length<=96 && v.grants.every(g=>str(g,80)))));
}

export function proposalGraph(plan:WorkflowPlan):WorkflowGraph {
  const nodes:WorkflowGraph['nodes']=[{id:'start',kind:'start',label:'Start',detail:'',position:{x:0,y:0}}];
  for(const [i,s] of plan.steps.entries()){
    nodes.push({id:'step'+(i+1),kind:'agent',label:s.name,detail:s.task,position:{x:260*(i+1),y:0},
      agentRevisionId:s.revisionId??'local-'+i,...(s.reviewOf!==undefined ? {resultFormat:'verdict' as const,
        reviewRetry:{shared:true as const,reworkNodeId:'step'+s.reviewOf,maxAttempts:s.maxAttempts!}} :
        {resultFormat:'text' as const,...(i?{previousAgentOutput:true as const}:{})})});
  }
  nodes.push({id:'end',kind:'end',label:'Finish',detail:'',position:{x:260*nodes.length,y:0}});
  return {name:plan.name,nodes,edges:nodes.slice(1).map((n,i)=>({id:'edge'+i,source:nodes[i].id,target:n.id,branch:'next'}))};
}

export function insertAgentAfter(plan:WorkflowPlan,index:number,agent:{revisionId:string;name:string;task:string}):WorkflowPlan {
  const selected=plan.steps[index];
  const steps=plan.steps.map(s=>s.reviewOf && s.reviewOf>index+1 ? {...s,reviewOf:s.reviewOf+1} : s);
  // A reviewer must stay in the shared review group, after all text steps.
  steps.splice(index+1,0,selected.reviewOf ? {...agent,reviewOf:selected.reviewOf,maxAttempts:selected.maxAttempts} : agent);
  return {...plan,steps};
}
