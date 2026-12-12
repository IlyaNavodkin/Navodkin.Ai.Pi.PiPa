import { constants, createWriteStream } from 'node:fs';
import { lstat, mkdir, open, opendir, realpath, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ARTIFACT_BLOB_DIRECTORY, artifactBlobHash, MAX_ARTIFACT_PROFILE_BYTES, MAX_ARTIFACTS_PER_PROFILE } from '../contracts/artifacts';
import { isProjectFileSegment } from '../contracts/files';
import type { ProfileSnapshot } from '../contracts/profile-backup';
import type { Artifacts } from './artifacts';
import { RequestError } from './request-error';
import type { Store } from './store';
import { copyPinnedSkills } from './profile-skill-backup';

const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;
const MAX_TRANSCRIPTS_BYTES = 512 * 1024 * 1024;
const MAX_DATABASE_BYTES = 512 * 1024 * 1024;
const MAX_SESSION_HEADER_BYTES = 65_536;
const MAX_SESSION_DIR_ENTRIES = 256;
const MAX_BACKUP_CONVERSATIONS = 10_000;
const MAX_BACKUP_TRANSCRIPTS = 4_095;
const STAGE_NAME = /^pi-pa-backup-stage-[a-zA-Z0-9]{6,32}$/;
const CONVERSATION_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const INVALID_DIRECTORY = 'Укажите пустую временную папку для резервной копии.';
const INVALID_TRANSCRIPT = 'Найден неподходящий файл сессии Pi. Резервная копия не создана.';
const TRANSCRIPT_LIMIT = 'Размер сессий Pi превышает лимит резервной копии.';
const INVALID_ARTIFACT = 'Файл сохранённого артефакта недоступен или повреждён. Резервная копия не создана.';

export async function validateBackupStage(directory: string): Promise<string> {
  if (!isAbsolute(directory) || !STAGE_NAME.test(basename(directory))) throw new RequestError(INVALID_DIRECTORY);
  const stage = resolve(directory);
  try {
    const root = await realpath(tmpdir());
    if (relative(root, dirname(stage)) !== '' || !(await lstat(stage)).isDirectory() ||
        relative(stage, await realpath(stage)) !== '') {
      throw new RequestError(INVALID_DIRECTORY);
    }
    const entries = await opendir(stage);
    try { if (await entries.read()) throw new RequestError(INVALID_DIRECTORY); }
    finally { await entries.close(); }
    return stage;
  } catch {
    throw new RequestError(INVALID_DIRECTORY);
  }
}

async function lstatIfPresent(path: string) {
  try { return await lstat(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function safeSessionDirectory(path: string): Promise<boolean> {
  const entry = await lstatIfPresent(path);
  if (!entry) return false;
  if (!entry.isDirectory() || relative(path, await realpath(path)) !== '') throw new RequestError(INVALID_TRANSCRIPT);
  return true;
}

async function transcriptName(directory: string): Promise<string | undefined> {
  let name: string | undefined;
  let seen = 0;
  const entries = await opendir(directory);
  for await (const entry of entries) {
    if (++seen > MAX_SESSION_DIR_ENTRIES) throw new RequestError(INVALID_TRANSCRIPT);
    if (extname(entry.name).toLowerCase() !== '.jsonl') continue;
    if (name || !entry.isFile() || !isProjectFileSegment(entry.name)) {
      throw new RequestError(INVALID_TRANSCRIPT);
    }
    name = entry.name;
  }
  return name;
}

async function hasSessionHeader(file: FileHandle, size: number): Promise<boolean> {
  const buffer = Buffer.alloc(Math.min(size, MAX_SESSION_HEADER_BYTES));
  let used = 0;
  while (used < buffer.length) {
    const { bytesRead } = await file.read(buffer, used, buffer.length - used, used);
    if (!bytesRead) break;
    const end = buffer.indexOf(10, used);
    used += bytesRead;
    if (end === -1) continue;
    try {
      const header: unknown = JSON.parse(buffer.toString('utf8', 0, end));
      return header !== null && typeof header === 'object' && 'type' in header && header.type === 'session' &&
        'id' in header && typeof header.id === 'string' && header.id.length > 0 &&
        'cwd' in header && typeof header.cwd === 'string' && isAbsolute(header.cwd);
    } catch { return false; }
  }
  return false;
}

async function copyTranscript(source: string, destination: string, remaining: number): Promise<number> {
  const entry = await lstat(source);
  if (!entry.isFile() || entry.nlink !== 1 || relative(source, await realpath(source)) !== '') throw new RequestError(INVALID_TRANSCRIPT);
  const file = await open(source, READ_FLAGS);
  try {
    const opened = await file.stat();
    if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== entry.ino || opened.dev !== entry.dev) throw new RequestError(INVALID_TRANSCRIPT);
    if (opened.size > remaining || opened.size > MAX_TRANSCRIPT_BYTES) throw new RequestError(TRANSCRIPT_LIMIT);
    if (!(await hasSessionHeader(file, opened.size))) throw new RequestError(INVALID_TRANSCRIPT);
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
    await pipeline(file.createReadStream({ start: 0, end: opened.size - 1, autoClose: false }),
      createWriteStream(destination, { flags: 'wx', mode: 0o600 }));
    const [closed, copied] = await Promise.all([file.stat(), lstat(destination)]);
    if (closed.size !== opened.size || closed.mtimeMs !== opened.mtimeMs || closed.ctimeMs !== opened.ctimeMs || copied.size !== opened.size) {
      throw new RequestError(INVALID_TRANSCRIPT);
    }
    return copied.size;
  } finally {
    await file.close();
  }
}

async function copyArtifacts(stage: string, artifacts: Pick<Artifacts, 'backupEntries' | 'readBackupBlob'>): Promise<void> {
  const entries = artifacts.backupEntries();
  if (!entries.length) return;
  if (entries.length > MAX_ARTIFACTS_PER_PROFILE) throw new RequestError(INVALID_ARTIFACT);
  const directory = join(stage, ARTIFACT_BLOB_DIRECTORY);
  await mkdir(directory, { mode: 0o700 });
  let total = 0;
  for (const entry of entries) {
    if (artifactBlobHash(entry.path) !== entry.sha256 || (total += entry.sizeBytes) > MAX_ARTIFACT_PROFILE_BYTES) {
      throw new RequestError(INVALID_ARTIFACT);
    }
    const result = await artifacts.readBackupBlob(entry);
    if (result.status !== 'ok' || result.bytes.length !== entry.sizeBytes) throw new RequestError(INVALID_ARTIFACT);
    const file = await open(join(directory, entry.sha256 + '.blob'), 'wx', 0o600);
    try {
      await file.writeFile(result.bytes);
      await file.sync();
    } finally { await file.close(); }
  }
}

export async function snapshotProfile(
  profile: string, stage: string, store: Store, artifacts?: Pick<Artifacts, 'backupEntries' | 'readBackupBlob'>,
): Promise<ProfileSnapshot> {
  const ids = store.backupConversationIds(MAX_BACKUP_CONVERSATIONS);
  const sessions = join(await realpath(profile), 'sessions');
  if (await safeSessionDirectory(sessions)) {
    let remaining = MAX_TRANSCRIPTS_BYTES;
    let remainingFiles = MAX_BACKUP_TRANSCRIPTS;
    for (const id of ids) {
      if (!CONVERSATION_ID.test(id)) throw new RequestError(INVALID_TRANSCRIPT);
      const directory = join(sessions, id);
      if (!(await safeSessionDirectory(directory))) continue;
      const name = await transcriptName(directory);
      if (name) {
        if (remainingFiles-- === 0) throw new RequestError('Количество сессий Pi превышает лимит резервной копии.');
        remaining -= await copyTranscript(join(directory, name), join(stage, 'sessions', id, name), remaining);
      }
    }
  }
  if (artifacts) await copyArtifacts(stage, artifacts);
  const database = join(stage, 'state.sqlite');
  await (await open(database, 'wx', 0o600)).close();
  const schemaVersion = await store.backupDatabase(database, MAX_DATABASE_BYTES);
  if ((await lstat(database)).size > MAX_DATABASE_BYTES) throw new RequestError('Размер SQLite превышает лимит резервной копии.');
  await copyPinnedSkills(profile, stage, database);
  return { kind: 'profile_snapshot', schemaVersion };
}
