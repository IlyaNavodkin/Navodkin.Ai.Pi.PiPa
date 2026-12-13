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
export interface WorkflowProposal {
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
export type ProposalRequest = ProposalAction | {type:'workflow.proposal.list';conversationId:string};

const str = (v:unknown, max:number): v is string => typeof v === 'string' && v.length <= max && !!v.trim();
const object = (v:unknown): v is Record<string,unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const keys = (v:Record<string,unknown>, allowed:string[]) => Object.keys(v).every(key=>allowed.includes(key));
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
      (v.type==='workflow.proposal.edit' ? isWorkflowPlan(v.plan) : v.type==='workflow.proposal.save' &&
        typeof v.publish==='boolean' && Array.isArray(v.grants) && v.grants.length<=96 && v.grants.every(g=>str(g,80)))));
}
