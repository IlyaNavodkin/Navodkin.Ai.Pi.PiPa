import { isProjectFileSegment, isProjectPathShape, type ProjectFileIssue } from './files';

export const MAX_ARTIFACT_BYTES = 4 * 1024 * 1024;
export const MAX_ARTIFACT_PROFILE_BYTES = 256 * 1024 * 1024;
export const MAX_ARTIFACTS_PER_PROFILE = 1024;
export const ARTIFACT_PAGE_SIZE = 50;
export const ARTIFACT_BLOB_DIRECTORY = 'artifacts';

export interface ArtifactScope {
  runId: string;
  activationId: string;
  turnId?: string;
}

export type ArtifactMime = 'text/plain' | 'application/octet-stream';

export interface ArtifactFile {
  sha256: string;
  sizeBytes: number;
  mime: ArtifactMime;
}

export interface ArtifactMetadata extends ArtifactFile {
  id: string;
  projectId: string;
  segments: string[];
  scope?: ArtifactScope;
  createdAt: string;
}

type CaptureSource = { projectId: string; segments: string[]; scope?: ArtifactScope };
export type ArtifactPreviewRequest = { type: 'artifact.capture.preview' } & CaptureSource;
export type ArtifactCaptureRequest = { type: 'artifact.capture'; requestId: string; expectedSha256: string } & CaptureSource;
export type ArtifactListRequest = { type: 'artifact.list'; projectId: string; runId?: string; before?: string };
export type ArtifactReadRequest = { type: 'artifact.read'; projectId: string; artifactId: string };
export type ArtifactRequest = ArtifactPreviewRequest | ArtifactCaptureRequest | ArtifactListRequest | ArtifactReadRequest;

export type ArtifactPreview = { kind: 'artifact_preview' } & (
  { status: 'ready'; file: ArtifactFile; text?: string } | { status: ProjectFileIssue | 'busy' }
);
export type ArtifactCaptureResult = { kind: 'artifact_capture' } & (
  { status: 'stored'; artifact: ArtifactMetadata } | { status: ProjectFileIssue | 'busy' | 'limit' | 'storage_failed' }
);
export type ArtifactReadResult = { kind: 'artifact_read'; artifact: ArtifactMetadata } & (
  { status: 'text'; text: string } | { status: 'binary' | 'too_large' | 'unavailable' | 'corrupt' | 'busy' }
);
export interface ArtifactPage {
  kind: 'artifact_page';
  artifacts: ArtifactMetadata[];
  nextBefore?: string;
}
export type ArtifactValue = ArtifactPreview | ArtifactCaptureResult | ArtifactReadResult | ArtifactPage;

export interface ArtifactExportRequest {
  projectId: string;
  artifactId: string;
  locale?: 'ru' | 'en';
}

export type ArtifactExportBytesRequest = { type: 'artifact.export.bytes'; projectId: string; artifactId: string };
export type ArtifactExportContent = { kind: 'artifact_export_content' } & (
  { status: 'ok'; artifact: ArtifactMetadata; base64: string } | { status: 'unavailable' | 'corrupt' | 'busy' }
);
export type ArtifactExportResult =
  | { status: 'exported'; name: string; sizeBytes: number }
  | { status: 'cancelled' }
  | { status: 'error'; reason: 'busy' | 'unavailable' | 'invalid_snapshot' | 'limit' | 'invalid_destination' | 'exists' | 'unsupported_filesystem' | 'write_failed' };

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const sha256 = /^[a-f0-9]{64}$/;

function isId(value: unknown): value is string { return typeof value === 'string' && uuid.test(value); }
export function isArtifactHash(value: unknown): value is string { return typeof value === 'string' && sha256.test(value); }

export function artifactBlobPath(hash: string): string { return ARTIFACT_BLOB_DIRECTORY + '/' + hash + '.blob'; }

export function artifactBlobHash(path: string): string | undefined {
  const [directory, name, extra] = path.split('/');
  if (directory !== ARTIFACT_BLOB_DIRECTORY || extra !== undefined || !name?.endsWith('.blob')) return;
  const hash = name.slice(0, -5);
  if (isArtifactHash(hash)) return hash;
}

function isScope(value: unknown): value is ArtifactScope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { runId, activationId, turnId } = value as Record<string, unknown>;
  return isId(runId) && isId(activationId) && (turnId === undefined || isId(turnId)) &&
    Object.keys(value).every(key => key === 'runId' || key === 'activationId' || key === 'turnId');
}

export function isArtifactRequest(value: unknown): value is ArtifactRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { type, projectId, runId, before, artifactId, segments, scope, requestId, expectedSha256 } = value as Record<string, unknown>;
  if (!isId(projectId)) return false;
  switch (type) {
    case 'artifact.list':
      return (runId === undefined || isId(runId)) && (before === undefined || isId(before));
    case 'artifact.read':
      return isId(artifactId);
    case 'artifact.capture.preview':
    case 'artifact.capture':
      return isProjectPathShape(segments) && segments.length > 0 && segments.every(isProjectFileSegment) &&
        (scope === undefined || isScope(scope)) &&
        (type === 'artifact.capture.preview' || isId(requestId) && isArtifactHash(expectedSha256));
    default:
      return false;
  }
}

export function isArtifactExportRequest(value: unknown): value is ArtifactExportRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { projectId, artifactId, locale } = value as Record<string, unknown>;
  return isId(projectId) && isId(artifactId) && (locale === undefined || locale === 'ru' || locale === 'en') &&
    Object.keys(value).every(key => key === 'projectId' || key === 'artifactId' || key === 'locale');
}

export function isArtifactExportBytesRequest(value: unknown): value is ArtifactExportBytesRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { type, projectId, artifactId } = value as Record<string, unknown>;
  return type === 'artifact.export.bytes' && isId(projectId) && isId(artifactId) && Object.keys(value).length === 3;
}
