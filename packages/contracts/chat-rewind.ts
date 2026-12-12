import { isProjectFileSegment } from './files';

export const MAX_REWIND_TURNS = 128;
export const MAX_REWIND_FILE_BYTES = 128 * 1024;
export const TURN_BOUNDARY = 'pi-pa-turn-boundary-v1';

export type ChatRewindMode = 'chat' | 'chat_and_files';
export type ChatRewindRequest =
  | { type: 'conversation.rewind.preview'; conversationId: string; turnId: string }
  | { type: 'conversation.rewind.apply'; conversationId: string; previewId: string; requestId: string; mode: ChatRewindMode };

export type RewindFilePlan =
  | { status: 'ready'; path: string }
  | { status: 'none' | 'incomplete' | 'conflict' | 'unsupported' | 'recovery'; path?: string };

export type ChatRewindPreview = { kind: 'chat_rewind_preview'; conversationId: string; turnId: string; previewId: string;
  removedCount: number; files: RewindFilePlan; expiresAt: number };

export type ChatRewindEvent = { type: 'conversation.rewound'; seq: number; conversation: import('./index').Conversation;
  removedTurnIds: string[]; beforeHistorySeq: number };

export type ChatRewindResult = { kind: 'chat_rewind_result' } & (
  { status: 'applied'; event: ChatRewindEvent; mode: ChatRewindMode; path?: string; recoveryPath?: string }
  | { status: 'refused' | 'recovery'; message: string; recoveryPath?: string }
);

export interface FileRevision {
  sha256: string;
  device: string;
  inode: string;
  size: number;
  modified: string;
  changed: string;
  mode: number;
  owner: string;
  group: string;
}

export type RewindFileEvidence =
  | { kind: 'complete' } | { kind: 'incomplete' }
  | { kind: 'file'; name: string; before: FileRevision; after: FileRevision; previous: string };

export function isRewindId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(value);
}

export function isChatRewindRequest(value: unknown): value is ChatRewindRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const fields = value as Record<string, unknown>;
  if (!isRewindId(fields.conversationId)) return false;
  if (fields.type === 'conversation.rewind.preview') return isRewindId(fields.turnId) && Object.keys(fields).length === 3;
  return fields.type === 'conversation.rewind.apply' && isRewindId(fields.previewId) && isRewindId(fields.requestId) &&
    (fields.mode === 'chat' || fields.mode === 'chat_and_files') && Object.keys(fields).length === 5;
}

// Refuse links, administrative paths, and likely credential files. No directory enumeration or Git queries needed.
export function isRewindFileName(name: unknown): name is string {
  return typeof name === 'string' && isProjectFileSegment(name) && !name.startsWith('.') &&
    !/^(?:auth|credentials|secrets?|tokens?|id_rsa)(?:\.|$)|\.(?:pem|pfx|key|p12|kdbx)$/iu.test(name);
}

export function isFileRevision(value: unknown): value is FileRevision {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return typeof item.sha256 === 'string' && /^[0-9a-f]{64}$/u.test(item.sha256) &&
    ['device','inode','owner','group'].every(key => typeof item[key] === 'string' && /^\d{1,32}$/u.test(item[key] as string)) &&
    ['modified','changed'].every(key => typeof item[key] === 'string' && /^-?\d{1,32}$/u.test(item[key] as string)) &&
    item.inode !== '0' && typeof item.size === 'number' && Number.isSafeInteger(item.size) && item.size >= 0 &&
    item.size <= MAX_REWIND_FILE_BYTES && typeof item.mode === 'number' && Number.isSafeInteger(item.mode) && item.mode >= 0 && item.mode <= 0o777;
}

export function isRewindFileEvidence(value: unknown): value is RewindFileEvidence {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  if (item.kind === 'complete' || item.kind === 'incomplete') return Object.keys(item).length === 1;
  return item.kind === 'file' && Object.keys(item).length === 5 && isRewindFileName(item.name) &&
    isFileRevision(item.before) && isFileRevision(item.after) && typeof item.previous === 'string' &&
    item.previous.length <= Math.ceil(MAX_REWIND_FILE_BYTES/3)*4 && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(item.previous);
}
