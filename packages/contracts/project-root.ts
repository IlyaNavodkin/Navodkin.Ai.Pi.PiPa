export type ProjectRootRequest = { type: 'project.resolveRoot'; projectId: string };

const identifier = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);

export function isProjectRootRequest(value: unknown): value is ProjectRootRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const request = value as Record<string, unknown>;
  return request.type === 'project.resolveRoot' && identifier(request.projectId) && Object.keys(request).length === 2;
}
