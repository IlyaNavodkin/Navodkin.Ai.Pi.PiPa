export const MAX_AGENT_SKILLS = 16;

export type SkillSource = 'pi-user' | 'user-agents' | 'project-pi' | 'project-agents';

export interface SkillCandidate {
  id: string;
  name: string;
  description: string;
  source: SkillSource;
  projectId?: string;
  manualOnly?: true;
}

export interface SkillSnapshot extends SkillCandidate {
  status: 'enabled' | 'disabled' | 'unavailable';
}

export interface SkillDiagnostic {
  source: SkillSource;
  path: string;
  message: string;
}

export type SkillRequest =
  | { type: 'skill.list'; projectId?: string; snapshotIds?: readonly string[] }
  | { type: 'skill.preview'; candidateId: string; projectId?: string }
  | { type: 'skill.disable'; snapshotId: string };

export type SkillValue =
  | { kind: 'skill_catalog'; candidates: SkillCandidate[]; diagnostics: SkillDiagnostic[]; snapshots: SkillSnapshot[] }
  | { kind: 'skill_preview'; candidate: SkillCandidate; text: string; files: string[] }
  | { kind: 'skill_snapshot'; snapshot: SkillSnapshot };

export function isSkillId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

export function isSkillName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
}

export function isSkillIdList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= MAX_AGENT_SKILLS && value.every(isSkillId) && new Set(value).size === value.length;
}

export function isSkillRequest(value: unknown): value is SkillRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('type' in value)) return false;
  const project = !('projectId' in value) || value.projectId === undefined ||
    (typeof value.projectId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.projectId));
  switch (value.type) {
    case 'skill.list': return project && (!('snapshotIds' in value) || value.snapshotIds === undefined || isSkillIdList(value.snapshotIds));
    case 'skill.preview': return project && 'candidateId' in value && isSkillId(value.candidateId);
    case 'skill.disable': return 'snapshotId' in value && isSkillId(value.snapshotId);
    default: return false;
  }
}
