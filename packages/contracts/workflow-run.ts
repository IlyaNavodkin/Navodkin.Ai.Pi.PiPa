import { isProjectWorktreeId } from './project-worktree';
import { findWorkflowParallelBlock, isWorkflowExecutableCheck, isWorkflowExecutablePath, isWorkflowPredicate, type ResultFormat, type WorkflowExecutableCheck,
  type WorkflowGraph, type WorkflowPredicateBranch } from './workflow';

export type WorkflowRunDesiredState = 'running' | 'paused' | 'cancelled';
export type WorkflowRunControlAction = 'pause' | 'resume' | 'cancel';
export type WorkflowRunStatus = 'queued' | 'running' | 'waiting_approval' | 'pausing' | 'paused' | 'cancelling' |
  'succeeded' | 'failed' | 'cancelled' | 'interrupted' | 'accepted_partial';
export type WorkflowActivationKind = 'start' | 'agent' | 'approval' | 'end' | 'condition' | 'check' | 'fanout' | 'join';
export type WorkflowActivationStatus = Exclude<WorkflowRunStatus, 'pausing' | 'cancelling' | 'accepted_partial'>;
export type WorkflowApprovalDecision = 'approve' | 'reject';

export type WorkflowJsonValue = null | boolean | number | string | WorkflowJsonValue[] | { [key: string]: WorkflowJsonValue };

export interface WorkflowReviewResult {
  verdict: 'PASS' | 'FAIL' | 'BLOCK';
  summary: string;
  findings: Array<{
    severity: 'critical' | 'high' | 'medium' | 'low';
    description: string;
    file?: string;
    line?: number;
  }>;
  artifacts: string[];
}

export type WorkflowStructuredResult = { format: 'json'; value: WorkflowJsonValue } | { format: 'verdict'; value: WorkflowReviewResult };

export interface WorkflowRunSummary {
  id: string;
  projectId: string;
  revisionId: string;
  workflowName: string;
  revisionNumber: number;
  status: WorkflowRunStatus;
  desiredState: WorkflowRunDesiredState;
  controlVersion: number;
  createdAt: string;
  updatedAt: string;
  error?: string;
}

export interface WorkflowActivation {
  projectActions?: { name: string; status: 'running' | 'succeeded' | 'failed' | 'unknown' }[];
  id: string;
  nodeId: string;
  label: string;
  kind: WorkflowActivationKind;
  status: WorkflowActivationStatus;
  visitNumber?: number;
  branch?: WorkflowPredicateBranch;
  turnId?: string;
  conversationId?: string;
  browser?: true;
  waitingForBrowser?: true;
  text?: string;
  resultFormat?: ResultFormat;
  result?: WorkflowStructuredResult;
  error?: string;
  attempts?: WorkflowAttempt[];
  canRetry?: true;
  canRework?: true;
  supersededByReworkId?: string;
  checkExecution?: WorkflowCheckExecution;
  resultRecovery?: { kind: 'invalid_format' | 'review_fail'; turnId: string; evidenceHash: string };
  correctedResult?: string;
}

export interface WorkflowCheckExecution {
  status: 'queued' | 'running' | 'pass' | 'fail' | 'block' | 'unknown' | 'cancelled';
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
  reason?: string;
}

export interface WorkflowCheckPreview {
  kind: 'workflow_check_preview';
  projectId: string;
  revisionId: string;
  cwd: string;
  checks: Array<WorkflowExecutableCheck & { nodeId: string; label: string; sha256: string }>;
  checkApprovalId?: string;
  expiresAt?: string;
}

export interface WorkflowCheckOutput {
  kind: 'workflow_check_output';
  runId: string;
  activationId: string;
  checkExecution: WorkflowCheckExecution;
}

export interface WorkflowFileComparison {
  kind: 'workflow_file_comparison';
  capturedAt: string;
  checkedAt: string;
  partial: boolean;
  changes: { path: string; status: 'added' | 'modified' | 'deleted' | 'uncertain' }[];
}

export type WorkflowSourceKind = 'previous' | 'draft' | 'review' | 'rework';
export interface WorkflowAttemptInput {
  kind: 'workflow_attempt_input';
  message: string;
  dispatched: boolean;
  sources?: { kind: WorkflowSourceKind; turnId: string; conversationId: string; label: string;
    visit: number; attempt: number; corrected: boolean; text: string }[];
}

export interface WorkflowAttempt {
  startedAtMs?: number;
  finishedAtMs?: number;
  usage?: import('./insights').TokenCounts;
  fileReview?: 'available' | 'unavailable';
  number: number;
  turnId: string;
  conversationId: string;
  status: 'queued' | 'running' | 'cancelling' | 'cancelled' | 'succeeded' | 'failed' | 'interrupted';
  error?: string;
}

export type WorkflowApprovalEvidence = { kind: 'run_input'; text: string } | { kind: 'agent_text'; text: string; turnId: string };

export interface WorkflowApproval {
  id: string;
  runId: string;
  activationId: string;
  nodeId: string;
  projectId: string;
  question: string;
  evidenceHash: string;
  evidence: WorkflowApprovalEvidence;
  version: number;
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  supersededByReworkId?: string;
}

export interface WorkflowRework {
  id: string;
  sourceActivationId: string;
  replacementActivationId: string;
  feedback: string;
  previousStatus: 'succeeded' | 'failed';
  createdAt: string;
}

export interface WorkflowRunParallelLane {
  projectId: string;
  nodeId: string;
  activationId?: string;
}

export interface WorkflowRunParallel {
  fanoutNodeId: string;
  joinNodeId: string;
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
  lanes: readonly [WorkflowRunParallelLane, WorkflowRunParallelLane];
  baseOid: string;
}

export interface WorkflowRun extends WorkflowRunSummary {
  nextNodeId?: string;
  input: string;
  maxActivations: number;
  activations: WorkflowActivation[];
  approvals: WorkflowApproval[];
  rework?: WorkflowRework;
  partialAcceptance?: { activationId: string; turnId: string; evidenceHash: string; decidedAt: string };
  parallel?: WorkflowRunParallel;
}

export type WorkflowRunRequest =
  | { type: 'workflow.run.prepareChecks'; projectId: string; revisionId: string }
  | { type: 'workflow.check.output'; runId: string; activationId: string }
  | { type: 'workflow.run.start'; projectId: string; revisionId: string; requestId: string; input: string; checkApprovalId?: string;
      worktreeProjectIds?: readonly [string, string] }
  | { type: 'workflow.run.list'; projectId?: string }
  | { type: 'workflow.run.get'; runId: string }
  | { type: 'workflow.attempt.input'; runId: string; activationId: string; turnId: string }
  | { type: 'workflow.attempt.files'; runId: string; activationId: string; turnId: string }
  | { type: 'workflow.run.control'; runId: string; requestId: string; expectedVersion: number; action: WorkflowRunControlAction; instruction?: { nodeId: string; text: string } }
  | { type: 'workflow.activation.retry'; runId: string; activationId: string; requestId: string; expectedAttempt: number }
  | { type: 'workflow.activation.rework'; runId: string; activationId: string; expectedTurnId: string; expectedVersion: number; requestId: string; feedback: string }
  | ({ type: 'workflow.activation.correctResult'; body: string } & WorkflowResultResolutionScope)
  | ({ type: 'workflow.activation.acceptPartial' } & WorkflowResultResolutionScope)
  | { type: 'workflow.approval.list'; projectId?: string }
  | { type: 'workflow.approval.decide'; approvalId: string; requestId: string; expectedVersion: number; evidenceHash: string; decision: WorkflowApprovalDecision };

export type WorkflowRunValue = WorkflowFileComparison | WorkflowAttemptInput | WorkflowRun | WorkflowCheckPreview | WorkflowCheckOutput | { runs: WorkflowRunSummary[] } | { approvals: WorkflowApproval[] };

export const MAX_WORKFLOW_INPUT_LENGTH = 8192;
export const MAX_WORKFLOW_RUN_ACTIVATIONS = 64;
export const MAX_WORKFLOW_ACTIVATION_ATTEMPTS = 3;
export const MAX_WORKFLOW_REWORK_FEEDBACK_LENGTH = 2048;
export const MAX_WORKFLOW_RESULT_LENGTH = 16_000;

export interface WorkflowResultResolutionScope {
  runId: string;
  activationId: string;
  expectedTurnId: string;
  expectedVersion: number;
  requestId: string;
  evidenceHash: string;
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 && value.trim().length > 0 && !value.includes('\0');
}

function distinctWorktreeProjects(value: unknown): value is readonly [string, string] {
  return Array.isArray(value) && value.length === 2 && isProjectWorktreeId(value[0]) && isProjectWorktreeId(value[1]) && value[0] !== value[1];
}

export function isWorkflowRunRequest(value: unknown): value is WorkflowRunRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const request = value as Record<string, unknown>;
  switch (request.type) {
    case 'workflow.run.prepareChecks':
      return identifier(request.projectId) && identifier(request.revisionId);
    case 'workflow.check.output':
      return identifier(request.runId) && identifier(request.activationId);
    case 'workflow.run.start':
      return identifier(request.projectId) && identifier(request.revisionId) && identifier(request.requestId) &&
        (request.checkApprovalId === undefined || identifier(request.checkApprovalId)) &&
        (request.worktreeProjectIds === undefined || distinctWorktreeProjects(request.worktreeProjectIds)) &&
        typeof request.input === 'string' && request.input.length <= MAX_WORKFLOW_INPUT_LENGTH && !request.input.includes('\0');
    case 'workflow.run.list':
    case 'workflow.approval.list':
      return request.projectId === undefined || identifier(request.projectId);
    case 'workflow.attempt.input':
    case 'workflow.attempt.files':
      return Object.keys(request).length === 4 && identifier(request.runId) && identifier(request.activationId) && identifier(request.turnId);
    case 'workflow.run.get':
      return identifier(request.runId);
    case 'workflow.activation.retry':
      return identifier(request.runId) && identifier(request.activationId) && identifier(request.requestId) &&
        typeof request.expectedAttempt === 'number' && Number.isSafeInteger(request.expectedAttempt) &&
        request.expectedAttempt >= 1 && request.expectedAttempt <= MAX_WORKFLOW_ACTIVATION_ATTEMPTS;
    case 'workflow.activation.rework':
      return identifier(request.runId) && identifier(request.activationId) && identifier(request.expectedTurnId) &&
        identifier(request.requestId) && typeof request.expectedVersion === 'number' && Number.isSafeInteger(request.expectedVersion) &&
        request.expectedVersion >= 1 && isWorkflowReworkFeedback(request.feedback);
    case 'workflow.run.control':
      return identifier(request.runId) && identifier(request.requestId) &&
        typeof request.expectedVersion === 'number' && Number.isSafeInteger(request.expectedVersion) && request.expectedVersion >= 1 &&
        (request.action === 'pause' || request.action === 'resume' || request.action === 'cancel') &&
        (request.instruction === undefined || (request.action === 'resume' && !!request.instruction &&
          typeof request.instruction === 'object' && 'nodeId' in request.instruction && identifier(request.instruction.nodeId) &&
          'text' in request.instruction && isWorkflowReworkFeedback(request.instruction.text)));
    case 'workflow.approval.decide':
      return identifier(request.approvalId) && identifier(request.requestId) &&
        typeof request.expectedVersion === 'number' && Number.isSafeInteger(request.expectedVersion) && request.expectedVersion >= 1 &&
        typeof request.evidenceHash === 'string' && /^[a-f0-9]{64}$/.test(request.evidenceHash) &&
        (request.decision === 'approve' || request.decision === 'reject');
    case 'workflow.activation.correctResult':
    case 'workflow.activation.acceptPartial':
      return identifier(request.runId) && identifier(request.activationId) && identifier(request.expectedTurnId) && identifier(request.requestId) &&
        typeof request.expectedVersion === 'number' && Number.isSafeInteger(request.expectedVersion) && request.expectedVersion >= 1 &&
        typeof request.evidenceHash === 'string' && /^[a-f0-9]{64}$/.test(request.evidenceHash) &&
        (request.type === 'workflow.activation.acceptPartial' || typeof request.body === 'string' &&
          request.body.length <= MAX_WORKFLOW_RESULT_LENGTH && request.body.trim().length > 0 && !request.body.includes('\0'));
    default:
      return false;
  }
}

export function isWorkflowReworkFeedback(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_WORKFLOW_REWORK_FEEDBACK_LENGTH && value.trim().length > 0 && !value.includes('\0');
}

export function supportsWorkflowRunGraph(graph: WorkflowGraph): boolean {
  if (graph.nodes.some(node => node.kind === 'fanout' || node.kind === 'join') && !findWorkflowParallelBlock(graph)) return false;
  return graph.nodes.every(node => {
    if (node.kind === 'check' && node.executableCheck !== undefined) {
      return node.predicate === undefined && isWorkflowExecutableCheck(node.executableCheck) &&
        isWorkflowExecutablePath(node.executableCheck.executable);
    }
    if (node.kind === 'check' || node.kind === 'condition') {
      return isWorkflowPredicate(node.predicate) && (node.predicate.operator === 'equals' || node.predicate.value.length > 0);
    }
    return true;
  });
}
