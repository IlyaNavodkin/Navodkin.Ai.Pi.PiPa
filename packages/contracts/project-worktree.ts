export type ProjectWorktreeCreate = {
  type: 'project.worktree.create'; projectId: string; previewId: string; baseOid: string; requestId: string;
};

export type ProjectWorktreeReview = { type: 'project.worktree.review'; projectId: string; worktreeId: string };

export type ProjectWorktreeRequest = ProjectWorktreeCreate | ProjectWorktreeReview
  | { type: 'project.worktree.preview'; projectId: string }
  | { type: 'project.worktree.list'; projectId: string };

export interface ProjectWorktreeOwnership {
  sourceProjectId: string;
  worktreeId: string;
  baseOid: string;
}

export type ProjectWorktreeFailure = 'stale' | 'unsupported' | 'git_unavailable' | 'limit' | 'cancelled' | 'failed';

export type ProjectWorktree = ProjectWorktreeOwnership & { createdAt: string; updatedAt: string } & (
  | { status: 'creating' }
  | { status: 'unknown'; reviewedAt?: string }
  | { status: 'failed'; failure: ProjectWorktreeFailure }
  | { status: 'ready'; projectId: string }
);

export type ProjectWorktreeJournalRejection = 'invalid' | 'conflict' | 'source_missing' | 'source_busy' | 'recovery_required';
export type ProjectWorktreeRejection = ProjectWorktreeJournalRejection
  | 'busy' | 'stale' | 'preview_expired' | 'unsupported' | 'git_unavailable' | 'limit';

export type ProjectWorktreePreview = {
  kind: 'project_worktree_preview'; projectId: string; previewId: string; baseOid: string; expiresAt: number;
};

export type ProjectWorktreeResult = { kind: 'project_worktree_result' } & (
  | { status: ProjectWorktree['status']; worktree: ProjectWorktree }
  | { status: 'rejected'; reason: ProjectWorktreeRejection }
);

export type ProjectWorktreeList = { kind: 'project_worktree_list'; projectId: string; worktrees: ProjectWorktree[] };
export type ProjectWorktreeValue = ProjectWorktreePreview | ProjectWorktreeResult | ProjectWorktreeList;

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sha1 = /^[a-f0-9]{40}$/;

export function isProjectWorktreeId(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36 && uuid.test(value);
}

export function isProjectWorktreeBaseOid(value: unknown): value is string {
  return typeof value === 'string' && value.length === 40 && sha1.test(value);
}

export function isProjectWorktreeRequest(value: unknown): value is ProjectWorktreeRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { type, projectId, previewId, baseOid, requestId, worktreeId } = value as Record<string, unknown>;
  if (!isProjectWorktreeId(projectId)) return false;
  const exactKeys = (keys: string[]) => Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
  if (type === 'project.worktree.preview' || type === 'project.worktree.list') return exactKeys(['type', 'projectId']);
  if (type === 'project.worktree.review') return exactKeys(['type', 'projectId', 'worktreeId']) && isProjectWorktreeId(worktreeId);
  return type === 'project.worktree.create' && exactKeys(['type', 'projectId', 'previewId', 'baseOid', 'requestId']) &&
    isProjectWorktreeId(previewId) && isProjectWorktreeId(requestId) && isProjectWorktreeBaseOid(baseOid);
}
