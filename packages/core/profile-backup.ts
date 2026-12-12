import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, mkdir, open, opendir, realpath, rmdir, unlink, type FileHandle } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { ARTIFACT_BLOB_DIRECTORY, artifactBlobHash, MAX_ARTIFACT_BYTES, MAX_ARTIFACT_PROFILE_BYTES, MAX_ARTIFACTS_PER_PROFILE } from '../contracts/artifacts';
import { isProjectFileSegment } from '../contracts/files';
import { checkProjectPath, readProjectBytes } from './project-files';
import {
  collectPinnedSkillPaths, MAX_BACKUP_SKILL_BYTES, MAX_BACKUP_SKILL_FILES, skillBackupPath,
  verifyPinnedSkillPayload,
} from './profile-skill-backup';

const manifestName = 'manifest.json';
const sqliteName = 'state.sqlite';
const sessions = 'sessions';
const manifestFormat = 'pi-pa.profile-backup';
const maxManifestBytes = 2 * 1024 * 1024;
const maxDatabaseBytes = 512 * 1024 * 1024;
const maxTranscriptBytes = 128 * 1024 * 1024;
const maxBundleBytes = 2 * 1024 * 1024 * 1024;
const maxSessionFiles = 4095;
const maxFiles = maxSessionFiles + MAX_ARTIFACTS_PER_PROFILE + MAX_BACKUP_SKILL_FILES + 1;
const blockSize = 64 * 1024;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sha256 = /^[a-f0-9]{64}$/;
const sqliteMagic = Buffer.from('SQLite format 3\0');
const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

export const INCOMPLETE_PROFILE_RESTORE = '.pipa-restore-incomplete';

export interface ProfileBackupEntry { path: string; sizeBytes: number; sha256: string }

export interface ProfileBackupManifest {
  format: typeof manifestFormat;
  version: 1 | 2;
  createdAt: string;
  files: ProfileBackupEntry[];
}

type BackupIssue = 'exists' | 'invalid_bundle' | 'invalid_path' | 'limit' | 'changed' | 'filesystem' | 'cancelled';

const errors: Record<BackupIssue, string> = {
  exists: 'Каталог назначения уже существует.',
  invalid_bundle: 'Резервная копия неполная или повреждена.',
  invalid_path: 'Выберите допустимые каталоги источника и назначения.',
  limit: 'Резервная копия превышает допустимый размер или число файлов.',
  changed: 'Файлы изменились во время чтения или восстановления.',
  filesystem: 'Не удалось прочитать или записать резервную копию.',
  cancelled: 'Операция резервного копирования отменена.',
};

export class ProfileBackupError extends Error {
  constructor(readonly code: BackupIssue, options?: ErrorOptions) {
    super(errors[code], options);
    this.name = 'ProfileBackupError';
  }
}

interface BackupOptions {
  signal?: AbortSignal;
  validateSnapshot?: (sqlitePath: string, artifactEntries: ProfileBackupEntry[]) => void | Promise<void>;
}

function isWithin(parent: string, child: string): boolean {
  const nested = relative(parent, child);
  return nested === '' || !isAbsolute(nested) && nested !== '..' && !nested.startsWith('..' + sep);
}

function fsCode(error: unknown): unknown {
  return error instanceof Error && 'code' in error ? error.code : undefined;
}

function mapError(error: unknown, signal: AbortSignal | undefined): ProfileBackupError {
  if (error instanceof ProfileBackupError) return error;
  return new ProfileBackupError(signal?.aborted ? 'cancelled' : 'filesystem', { cause: error });
}

function sameIdentity(first: BigIntStats, second: BigIntStats): boolean {
  return first.ino !== 0n && first.ino === second.ino && first.dev === second.dev;
}

function sameRevision(first: BigIntStats, second: BigIntStats): boolean {
  return sameIdentity(first, second) && first.mtimeNs === second.mtimeNs && first.ctimeNs === second.ctimeNs &&
    first.size === second.size && first.nlink === second.nlink;
}

function allowedPayload(path: string): string[] | undefined {
  if (path === sqliteName) return [sqliteName];
  if (artifactBlobHash(path)) return path.split('/');
  if (skillBackupPath(path)) return path.split('/');
  const segments = path.split('/');
  if (segments.length === 3 && segments[0] === sessions && uuid.test(segments[1]) &&
      segments[2].length > '.jsonl'.length && segments[2].toLowerCase().endsWith('.jsonl') && isProjectFileSegment(segments[2])) {
    return segments;
  }
  return undefined;
}

function limitFor(segments: string[]): number {
  const skill = skillBackupPath(segments.join('/'));
  if (skill) return skill.limit;
  return segments[0] === ARTIFACT_BLOB_DIRECTORY ? MAX_ARTIFACT_BYTES : segments.length === 1 ? maxDatabaseBytes : maxTranscriptBytes;
}

async function sourceDirectory(path: string): Promise<string> {
  const checked = await checkProjectPath(path, []);
  if (checked.status !== 'ok' || !checked.stats.isDirectory()) throw new ProfileBackupError('invalid_path');
  return checked.path;
}

async function destinationPath(source: string, destination: string): Promise<string> {
  if (!isAbsolute(destination) || !isProjectFileSegment(basename(destination))) throw new ProfileBackupError('invalid_path');
  const resolved = join(await realpath(dirname(destination)), basename(destination));
  if (isWithin(source, resolved) || isWithin(resolved, source)) throw new ProfileBackupError('invalid_path');
  return resolved;
}

interface OwnedPath { segments: string[]; stats: BigIntStats }

class FreshDirectory {
  private readonly owned = new Map<string, OwnedPath>();

  private constructor(readonly root: string, stats: BigIntStats) { this.remember([], stats); }

  static async create(root: string): Promise<FreshDirectory> {
    try { await mkdir(root, { mode: 0o700 }); }
    catch (error) {
      if (fsCode(error) === 'EEXIST') throw new ProfileBackupError('exists');
      throw error;
    }
    const stats = await lstat(root, { bigint: true });
    if (!stats.isDirectory() || stats.isSymbolicLink()) throw new ProfileBackupError('changed');
    return new FreshDirectory(root, stats);
  }

  private remember(segments: string[], stats: BigIntStats) {
    this.owned.set(segments.join('/'), { segments, stats });
  }

  private async isOwned(segments: string[]): Promise<boolean> {
    const current = await checkProjectPath(this.root, segments);
    return current.status === 'ok' && current.lineage.every((stats, index) => {
      const owner = this.owned.get(segments.slice(0, index).join('/'));
      return owner !== undefined && sameIdentity(owner.stats, stats);
    });
  }

  async openFile(segments: string[]): Promise<FileHandle> {
    for (let depth = 1; depth < segments.length; depth++) {
      const prefix = segments.slice(0, depth);
      if (this.owned.has(prefix.join('/'))) continue;
      if (!await this.isOwned(prefix.slice(0, -1))) throw new ProfileBackupError('changed');
      const path = join(this.root, ...prefix);
      await mkdir(path, { mode: 0o700 });
      this.remember(prefix, await lstat(path, { bigint: true }));
    }
    if (!await this.isOwned(segments.slice(0, -1))) throw new ProfileBackupError('changed');
    const file = await open(join(this.root, ...segments), 'wx', 0o600);
    try {
      this.remember(segments, await file.stat({ bigint: true }));
      if (!await this.isOwned(segments)) throw new ProfileBackupError('changed');
      return file;
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  async finishRestore(): Promise<void> {
    if (!await this.isOwned([INCOMPLETE_PROFILE_RESTORE])) throw new ProfileBackupError('changed');
    await unlink(join(this.root, INCOMPLETE_PROFILE_RESTORE));
    this.owned.delete(INCOMPLETE_PROFILE_RESTORE);
  }

  async cleanup(): Promise<void> {
    for (const { segments, stats } of [...this.owned.values()].reverse()) {
      if (!segments.length || segments[0] === INCOMPLETE_PROFILE_RESTORE || !await this.isOwned(segments)) continue;
      const path = join(this.root, ...segments);
      if (stats.isDirectory()) await rmdir(path).catch(() => undefined);
      else if (stats.isFile()) await unlink(path).catch(() => undefined);
    }
    if (!await this.isOwned([])) return;
    if (this.owned.has(INCOMPLETE_PROFILE_RESTORE)) {
      // Keep the fence if foreign files prevent removal of the failed restore.
      for await (const item of await opendir(this.root)) {
        if (item.name !== INCOMPLETE_PROFILE_RESTORE) return;
      }
      if (await this.isOwned([INCOMPLETE_PROFILE_RESTORE])) {
        await unlink(join(this.root, INCOMPLETE_PROFILE_RESTORE)).catch(() => undefined);
      }
    }
    await rmdir(this.root).catch(() => undefined);
  }
}

async function collectArtifactPayload(root: string, strict: boolean, signal?: AbortSignal): Promise<string[]> {
  const directory = await checkProjectPath(root, [ARTIFACT_BLOB_DIRECTORY]);
  if (directory.status === 'not_found') return [];
  if (directory.status !== 'ok' || !directory.stats.isDirectory()) throw new ProfileBackupError('invalid_path');
  const paths: string[] = [];
  for await (const entry of await opendir(directory.path)) {
    signal?.throwIfAborted();
    const path = [ARTIFACT_BLOB_DIRECTORY, entry.name].join('/');
    if (!entry.isFile() || !artifactBlobHash(path)) throw new ProfileBackupError('invalid_bundle');
    paths.push(path);
    if (paths.length > MAX_ARTIFACTS_PER_PROFILE) throw new ProfileBackupError('limit');
  }
  if (strict && !paths.length) throw new ProfileBackupError('invalid_bundle');
  return paths;
}

async function collectPayload(root: string, strict: boolean, signal?: AbortSignal): Promise<string[]> {
  if (strict) {
    for await (const entry of await opendir(root)) {
      signal?.throwIfAborted();
      if (![manifestName, sqliteName, sessions, ARTIFACT_BLOB_DIRECTORY, 'skill-snapshots'].includes(entry.name)) throw new ProfileBackupError('invalid_bundle');
    }
  }
  const result = [sqliteName, ...await collectArtifactPayload(root, strict, signal), ...await checkedSkillPaths(root, signal)];
  const sessionDirectory = await checkProjectPath(root, [sessions]);
  if (sessionDirectory.status === 'not_found') return result.sort();
  if (sessionDirectory.status !== 'ok' || !sessionDirectory.stats.isDirectory()) throw new ProfileBackupError('invalid_path');
  let scanned = 0;
  let transcripts = 0;
  for await (const chat of await opendir(sessionDirectory.path)) {
    signal?.throwIfAborted();
    if (++scanned > maxSessionFiles * 2 + 2) throw new ProfileBackupError('limit');
    if (!uuid.test(chat.name)) {
      if (strict) throw new ProfileBackupError('invalid_bundle');
      continue;
    }
    const chatDir = await checkProjectPath(root, [sessions, chat.name]);
    if (chatDir.status !== 'ok' || !chatDir.stats.isDirectory()) throw new ProfileBackupError('invalid_path');
    let transcriptFound = false;
    for await (const item of await opendir(chatDir.path)) {
      signal?.throwIfAborted();
      if (++scanned > maxSessionFiles * 2 + 2) throw new ProfileBackupError('limit');
      if (!item.name.toLowerCase().endsWith('.jsonl') && !strict) continue;
      const path = [sessions, chat.name, item.name].join('/');
      if (transcriptFound || !allowedPayload(path) || !item.isFile()) throw new ProfileBackupError('invalid_bundle');
      transcriptFound = true;
      result.push(path);
      if (++transcripts > maxSessionFiles) throw new ProfileBackupError('limit');
    }
    if (strict && !transcriptFound) throw new ProfileBackupError('invalid_bundle');
  }
  return result.sort();
}

async function checkedSkillPaths(root: string, signal?: AbortSignal): Promise<string[]> {
  try { return await collectPinnedSkillPaths(root, signal); }
  catch (error) {
    signal?.throwIfAborted();
    throw new ProfileBackupError('invalid_bundle', { cause: error });
  }
}

async function verifySkills(root: string, files: ProfileBackupEntry[]): Promise<void> {
  try { verifyPinnedSkillPayload(join(root, sqliteName), files); }
  catch (error) { throw new ProfileBackupError('invalid_bundle', { cause: error }); }
}

function checkHeader(buffer: Buffer, isDatabase: boolean): void {
  if (isDatabase) {
    if (!buffer.subarray(0, sqliteMagic.length).equals(sqliteMagic)) throw new ProfileBackupError('invalid_bundle');
    return;
  }
  const end = buffer.indexOf(0x0a);
  if (end === -1) throw new ProfileBackupError('invalid_bundle');
  try {
    const header = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, end))) as unknown;
    if (header && typeof header === 'object' && 'type' in header && header.type === 'session' &&
        'id' in header && typeof header.id === 'string' && uuid.test(header.id) &&
        'cwd' in header && typeof header.cwd === 'string' && header.cwd && !header.cwd.includes('\0')) return;
  } catch (error) {
    throw new ProfileBackupError('invalid_bundle', { cause: error });
  }
  throw new ProfileBackupError('invalid_bundle');
}

async function writeBlock(file: FileHandle, buffer: Buffer): Promise<void> {
  for (let offset = 0; offset < buffer.length;) {
    const { bytesWritten } = await file.write(buffer, offset, buffer.length - offset);
    if (!bytesWritten) throw new ProfileBackupError('filesystem');
    offset += bytesWritten;
  }
}

async function streamPayload(
  root: string, path: string, limit: number, output: FreshDirectory | undefined, signal?: AbortSignal, expected?: ProfileBackupEntry,
): Promise<ProfileBackupEntry> {
  signal?.throwIfAborted();
  const segments = allowedPayload(path);
  if (!segments) throw new ProfileBackupError('invalid_bundle');
  const artifactHash = artifactBlobHash(path);
  const rawBody = artifactHash !== undefined || skillBackupPath(path) !== undefined;
  const checked = await checkProjectPath(root, segments);
  if (checked.status !== 'ok' || !checked.stats.isFile() || checked.stats.nlink !== 1n) throw new ProfileBackupError('invalid_bundle');
  if (checked.stats.size > limitFor(segments)) throw new ProfileBackupError('limit');
  if (expected && checked.stats.size !== BigInt(expected.sizeBytes)) throw new ProfileBackupError('invalid_bundle');
  if (checked.stats.size > limit) throw new ProfileBackupError('limit');
  const file = await open(checked.path, readFlags);
  let target: FileHandle | undefined;
  const unchanged = async () => {
    const current = await checkProjectPath(root, segments);
    return current.status === 'ok' && sameRevision(checked.stats, current.stats) &&
      checked.lineage.every((stats, index) => sameIdentity(stats, current.lineage[index]));
  };
  try {
    if (!sameRevision(checked.stats, await file.stat({ bigint: true })) || !await unchanged()) throw new ProfileBackupError('changed');
    if (rawBody) target = await output?.openFile(segments);
    const size = Number(checked.stats.size);
    const digest = createHash('sha256');
    const buffer = Buffer.allocUnsafe(blockSize);
    let bytes = 0;
    while (bytes < size) {
      signal?.throwIfAborted();
      const readLength = Math.min(buffer.length, size - bytes);
      let fill = 0;
      while (fill < readLength) {
        const { bytesRead } = await file.read(buffer, fill, readLength - fill, bytes + fill);
        if (bytesRead === 0) throw new ProfileBackupError('changed');
        fill += bytesRead;
      }
      const chunk = buffer.subarray(0, fill);
      if (bytes === 0 && !rawBody) {
        checkHeader(chunk, path === sqliteName);
        target = await output?.openFile(segments);
      }
      digest.update(chunk);
      if (target) await writeBlock(target, chunk);
      bytes += fill;
    }
    if (!bytes && !rawBody) throw new ProfileBackupError('invalid_bundle');
    if (!sameRevision(checked.stats, await file.stat({ bigint: true })) || !await unchanged()) throw new ProfileBackupError('changed');
    const hash = digest.digest('hex');
    if ((artifactHash && hash !== artifactHash) || (expected && hash !== expected.sha256)) throw new ProfileBackupError('invalid_bundle');
    await target?.sync();
    return { path, sha256: hash, sizeBytes: bytes };
  } finally {
    try { await target?.close(); }
    finally { await file.close(); }
  }
}

function asManifest(value: unknown): ProfileBackupManifest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ProfileBackupError('invalid_bundle');
  const fields = value as Record<string, unknown>;
  if (Object.keys(fields).length !== 4 || fields.format !== manifestFormat || (fields.version !== 1 && fields.version !== 2) ||
      typeof fields.createdAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(fields.createdAt) ||
      !Number.isFinite(Date.parse(fields.createdAt)) || !Array.isArray(fields.files) || !fields.files.length) {
    throw new ProfileBackupError('invalid_bundle');
  }
  if (fields.files.length > maxFiles) throw new ProfileBackupError('limit');
  const seen = new Set<string>();
  const files: ProfileBackupEntry[] = [];
  let total = 0;
  let artifactBytes = 0;
  let artifactEntries = 0;
  let skillEntries = 0;
  let skillBytes = 0;
  let transcriptEntries = 0;
  for (const value of fields.files) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ProfileBackupError('invalid_bundle');
    const { path, sizeBytes, sha256: hash } = value as Record<string, unknown>;
    if (Object.keys(value).length !== 3 || typeof path !== 'string' || typeof sizeBytes !== 'number' ||
        !Number.isSafeInteger(sizeBytes) || sizeBytes < 0 || typeof hash !== 'string' || !sha256.test(hash)) {
      throw new ProfileBackupError('invalid_bundle');
    }
    const segments = allowedPayload(path);
    const artifactHash = artifactBlobHash(path);
    const skill = skillBackupPath(path);
    const key = segments?.[0] === sessions ? segments[1] : path.toLowerCase();
    if (!segments || seen.has(key) || (artifactHash ? hash !== artifactHash : !skill && sizeBytes === 0) ||
        (skill && fields.version !== 2)) throw new ProfileBackupError('invalid_bundle');
    if (skill && (++skillEntries > MAX_BACKUP_SKILL_FILES || (skillBytes += sizeBytes) > MAX_BACKUP_SKILL_BYTES)) {
      throw new ProfileBackupError('limit');
    }
    if (sizeBytes > limitFor(segments) || (total += sizeBytes) > maxBundleBytes) throw new ProfileBackupError('limit');
    if (artifactHash && (++artifactEntries > MAX_ARTIFACTS_PER_PROFILE || (artifactBytes += sizeBytes) > MAX_ARTIFACT_PROFILE_BYTES)) {
      throw new ProfileBackupError('limit');
    }
    if (segments[0] === sessions && ++transcriptEntries > maxSessionFiles) throw new ProfileBackupError('limit');
    seen.add(key);
    files.push({ path, sizeBytes, sha256: hash });
  }
  if (!seen.has(sqliteName) || (fields.version === 2 && !skillEntries)) throw new ProfileBackupError('invalid_bundle');
  return { format: manifestFormat, version: fields.version, createdAt: fields.createdAt, files };
}

async function validateSnapshot(
  output: FreshDirectory, files: ProfileBackupEntry[], validate: BackupOptions['validateSnapshot'],
): Promise<void> {
  const artifactEntries = files.filter(({ path }) => artifactBlobHash(path));
  if (!validate) {
    if (artifactEntries.length) throw new ProfileBackupError('invalid_bundle');
    return;
  }
  const sqlite = join(output.root, sqliteName);
  const before = await lstat(sqlite, { bigint: true });
  try { await validate(sqlite, artifactEntries); }
  catch (error) { throw new ProfileBackupError('invalid_bundle', { cause: error }); }
  if (!sameRevision(before, await lstat(sqlite, { bigint: true }))) throw new ProfileBackupError('changed');
}

export async function createProfileBackup(sourceSnapshotDir: string, newBundleDir: string, options: BackupOptions = {}): Promise<ProfileBackupManifest> {
  const { signal } = options;
  let output: FreshDirectory | undefined;
  try {
    signal?.throwIfAborted();
    const source = await sourceDirectory(sourceSnapshotDir);
    const destination = await destinationPath(source, newBundleDir);
    const paths = await collectPayload(source, false, signal);
    output = await FreshDirectory.create(destination);
    const manifest: ProfileBackupManifest = { format: manifestFormat, version: paths.some(skillBackupPath) ? 2 : 1,
      createdAt: new Date().toISOString(), files: [] };
    let remaining = maxBundleBytes;
    let remainingArtifacts = MAX_ARTIFACT_PROFILE_BYTES;
    for (const path of paths) {
      const artifact = artifactBlobHash(path) !== undefined;
      const entry = await streamPayload(source, path, artifact ? Math.min(remaining, remainingArtifacts) : remaining, output, signal);
      remaining -= entry.sizeBytes;
      if (artifact) remainingArtifacts -= entry.sizeBytes;
      manifest.files.push(entry);
    }
    if (manifest.version === 2) {
      await checkedSkillPaths(output.root, signal);
      await verifySkills(output.root, manifest.files);
    }
    await validateSnapshot(output, manifest.files, options.validateSnapshot);
    const bytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
    if (bytes.length > maxManifestBytes) throw new ProfileBackupError('limit');
    signal?.throwIfAborted();
    const file = await output.openFile([manifestName]);
    try {
      await writeBlock(file, bytes);
      await file.sync();
    } finally { await file.close(); }
    return manifest;
  } catch (error) {
    await output?.cleanup().catch(() => undefined);
    throw mapError(error, signal);
  }
}

async function readManifest(source: string): Promise<ProfileBackupManifest> {
  const result = await readProjectBytes(source, [manifestName], maxManifestBytes);
  if (result.status === 'too_large') throw new ProfileBackupError('limit');
  if (result.status !== 'ok') throw new ProfileBackupError('invalid_bundle');
  try {
    return asManifest(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(result.bytes)));
  } catch (error) {
    if (error instanceof ProfileBackupError) throw error;
    throw new ProfileBackupError('invalid_bundle', { cause: error });
  }
}

export async function restoreProfileBackup(bundleDir: string, newProfileDir: string, options: BackupOptions = {}): Promise<ProfileBackupManifest> {
  const { signal } = options;
  let output: FreshDirectory | undefined;
  try {
    signal?.throwIfAborted();
    const source = await sourceDirectory(bundleDir);
    const destination = await destinationPath(source, newProfileDir);
    const manifest = await readManifest(source);
    const declared = new Set(manifest.files.map(entry => entry.path));
    const actual = await collectPayload(source, true, signal);
    if (actual.length !== declared.size || actual.some(path => !declared.has(path))) throw new ProfileBackupError('invalid_bundle');
    for (const entry of manifest.files) await streamPayload(source, entry.path, entry.sizeBytes, undefined, signal, entry);
    if (manifest.version === 2) await verifySkills(source, manifest.files);
    signal?.throwIfAborted();
    output = await FreshDirectory.create(destination);
    const marker = await output.openFile([INCOMPLETE_PROFILE_RESTORE]);
    try { await marker.sync(); }
    finally { await marker.close(); }
    for (const entry of manifest.files) await streamPayload(source, entry.path, entry.sizeBytes, output, signal, entry);
    signal?.throwIfAborted();
    if (manifest.version === 2) {
      await checkedSkillPaths(output.root, signal);
      await verifySkills(output.root, manifest.files);
    }
    await validateSnapshot(output, manifest.files, options.validateSnapshot);
    signal?.throwIfAborted();
    await output.finishRestore();
    return manifest;
  } catch (error) {
    await output?.cleanup().catch(() => undefined);
    throw mapError(error, signal);
  }
}
