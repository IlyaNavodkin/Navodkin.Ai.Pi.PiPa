export const MAX_PROJECT_DIRECTORY_ENTRIES = 256;
export const MAX_PROJECT_PREVIEW_BYTES = 128 * 1024;
export const MAX_ATTACHED_FILE_CHARACTERS = 12_000;
export const MAX_ATTACHED_FILES = 4;
const MAX_PATH_DEPTH = 32;
const MAX_SEGMENT_LENGTH = 255;
const MAX_RELATIVE_LENGTH = 4096;

export type ProjectFilesRequest =
  | { type: 'project.files.list'; projectId: string; segments: string[] }
  | { type: 'project.files.media'; projectId:string; segments:string[] }
  | { type: 'project.files.read'; projectId: string; segments: string[] };

export interface ProjectFileEntry {
  name: string;
  type: 'directory' | 'file' | 'blocked';
}

export type ProjectFileIssue =
  | 'invalid_path' | 'not_found' | 'not_directory' | 'not_file' | 'blocked' | 'unreadable' | 'changed'
  | 'too_large' | 'binary' | 'invalid_utf8';

type FailedAccess = { status: ProjectFileIssue };

export type ProjectDirectoryResult = { kind: 'directory' } & (
  { status: 'ok'; entries: ProjectFileEntry[]; truncated: boolean } | FailedAccess
);
export type ProjectFileResult = { kind: 'file' } & (
  { status: 'ok'; text: string; sizeBytes: number } | FailedAccess
);
export const MAX_MEDIA_BYTES = 16 * 1024 * 1024
export function projectMediaType(name:string) {
  const types:Record<string,string> = {
    png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg', gif:'image/gif', webp:'image/webp', avif:'image/avif', bmp:'image/bmp', svg:'image/svg+xml',
    mp3:'audio/mpeg', wav:'audio/wav', ogg:'audio/ogg', oga:'audio/ogg', m4a:'audio/mp4', aac:'audio/aac', flac:'audio/flac', opus:'audio/ogg'
  }
  const extension = /\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase()
  return extension && Object.hasOwn(types,extension) ? types[extension] : undefined
}
export type ProjectMediaResult = {kind:'media'} & ({status:'ok'; mime:string; base64:string} | FailedAccess)
export type ProjectFilesResult = ProjectDirectoryResult | ProjectFileResult | ProjectMediaResult;

export interface ProjectFileAttachment { local?: true; projectId: string; segments: string[]; text: string }

export type FileSuggestions = {
  kind: 'file_suggestions'
  matches: { segments: string[]; directory: boolean }[]
  truncated: boolean
  issue?: ProjectFileIssue
}

export function isProjectPathShape(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= MAX_PATH_DEPTH &&
    [...value].every(segment => typeof segment === 'string' && segment.length <= MAX_SEGMENT_LENGTH) &&
    value.join('/').length <= MAX_RELATIVE_LENGTH;
}

export function isProjectFileSegment(name: string): boolean {
  if (!name || name.length > MAX_SEGMENT_LENGTH || /[\u0000-\u001f<>:"/\\|?*]|[ .]$/.test(name)) return false;
  const stem = name.split('.', 1)[0].trimEnd();
  return !/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])$/i.test(stem);
}

export function isProjectFilesRequest(value: unknown): value is ProjectFilesRequest {
  if (!value || typeof value !== 'object') return false;
  const { type, projectId, segments } = value as Record<string, unknown>;
  return (type === 'project.files.list' || type === 'project.files.media' || type === 'project.files.read') &&
    typeof projectId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(projectId) &&
    isProjectPathShape(segments);
}

export function isProjectFileAttachment(value: unknown): value is ProjectFileAttachment {
  if (!value || typeof value !== 'object') return false;
  const { projectId, segments, text, local } = value as Record<string, unknown>;
  return typeof projectId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(projectId) &&
    isProjectPathShape(segments) && segments.length > 0 && (local === undefined || local === true && segments.length === 1) && segments.every(isProjectFileSegment) &&
    typeof text === 'string' && text.length <= MAX_ATTACHED_FILE_CHARACTERS && !text.includes('\0');
}
