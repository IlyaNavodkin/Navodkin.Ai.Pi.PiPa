import { isProjectFileSegment, isProjectPathShape } from './files';

export type ProjectRevertRequest =
  | { type: 'project.revert.preview'; projectId: string; segments: string[] }
  | { type: 'project.revert.apply'; projectId: string; previewId: string; requestId: string };

export type ProjectRevertPreview = { kind: 'file_revert_preview' } & (
  | { status: 'ready'; previewId: string; segments: string[]; beforeSha256: string; afterSha256: string; patch: string; expiresAt: number }
  | { status: 'unchanged' | 'unsupported' | 'conflict' | 'recovery' | 'failed'; message: string; recoveryPath?: string }
);

export type ProjectRevertResult = {
  kind: 'file_revert_result';
  status: 'applied' | 'conflict' | 'failed' | 'unknown';
  message: string;
  recoveryPath?: string;
};

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function isRevertPath(value: unknown): value is string[] {
  return isProjectPathShape(value) && value.length > 0 && value.every(segment =>
    isProjectFileSegment(segment) && segment.toLowerCase() !== '.git' && !segment.toLowerCase().startsWith('.pi-pa-revert-'));
}

export function isProjectRevertRequest(value: unknown): value is ProjectRevertRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { type, projectId, segments, previewId, requestId } = value as Record<string, unknown>;
  if (typeof projectId !== 'string' || !uuid.test(projectId)) return false;
  if (type === 'project.revert.preview') return isRevertPath(segments);
  return type === 'project.revert.apply' && typeof previewId === 'string' && uuid.test(previewId) &&
    typeof requestId === 'string' && uuid.test(requestId);
}
