export const MAX_WORKFLOW_COMMENT_LENGTH = 4_000;
export const MAX_WORKFLOW_COMMENTS = 2_000;
export const WORKFLOW_COMMENT_PAGE_SIZE = 50;

export interface WorkflowComment {
  id: string;
  runId: string;
  body: string;
  createdAt: string;
}

export interface WorkflowCommentsPage {
  kind: 'workflow_comments';
  comments: WorkflowComment[];
  olderCursor?: string;
}

export interface WorkflowCommentResult {
  kind: 'workflow_comment';
  comment: WorkflowComment;
}

export type WorkflowCommentRequest =
  | { type: 'workflow.comments.list'; runId: string; before?: string }
  | { type: 'workflow.comments.post'; runId: string; requestId: string; body: string };

function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 && value.trim().length > 0 && !value.includes('\0');
}

export function isWorkflowCommentBody(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_WORKFLOW_COMMENT_LENGTH && value.trim().length > 0 && !value.includes('\0');
}

export function isWorkflowCommentRequest(value: unknown): value is WorkflowCommentRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const request = value as Record<string, unknown>;
  if (!identifier(request.runId)) return false;
  if (request.type === 'workflow.comments.list') return request.before === undefined || identifier(request.before);
  return request.type === 'workflow.comments.post' && identifier(request.requestId) && isWorkflowCommentBody(request.body);
}
