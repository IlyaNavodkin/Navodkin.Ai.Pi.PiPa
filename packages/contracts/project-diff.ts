export const MAX_PROJECT_DIFF_BYTES = 192 * 1024;
export type ProjectDiffMode = 'staged' | 'unstaged';
export type ProjectDiffRequest = { type: 'project.diff.read'; projectId: string; mode: ProjectDiffMode };

export type ProjectDiffIssue = 'no_repository' | 'git_unavailable' | 'unsupported_repository' | 'changed' | 'busy' | 'timeout' | 'error';
export type ProjectDiffResult = { kind: 'git_diff' } & (
  { status: 'ok'; text: string; truncated: boolean } | { status: ProjectDiffIssue }
);

export function isProjectDiffRequest(value: unknown): value is ProjectDiffRequest {
  if (!value || typeof value !== 'object') return false;
  const { type, projectId, mode } = value as Record<string, unknown>;
  return type === 'project.diff.read' && typeof projectId === 'string' &&
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(projectId) &&
    (mode === 'staged' || mode === 'unstaged');
}
