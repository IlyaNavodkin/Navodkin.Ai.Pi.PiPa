export interface RecoveryInboxRequest {
  type: 'recovery.list';
  projectId?: string;
}

export type RecoveryItem =
  | { kind: 'project_revert'; projectId: string; previewId: string; status: 'moving' | 'unknown'; path: string; recoveryPath?: string; targetMissing?: true }
  | { kind: 'workflow_run'; projectId: string; runId: string; revisionId: string; status: 'interrupted'; conversationId?: string }
  | { kind: 'workflow_check'; projectId: string; runId: string; activationId: string; status: 'unknown' }
  | { kind: 'mcp_invocation'; projectId: string; conversationId: string; turnId: string; invocationId: string; toolName: string; status: 'unknown' }
  | { kind: 'chat_runtime'; projectId: string; conversationId: string; status: 'blocked' };

export interface RecoveryInbox {
  kind: 'recovery_inbox';
  items: RecoveryItem[];
  truncated: boolean;
}

export function isRecoveryInboxRequest(value: unknown): value is RecoveryInboxRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('type' in value) || value.type !== 'recovery.list') return false;
  return !('projectId' in value) || value.projectId === undefined ||
    (typeof value.projectId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value.projectId));
}
