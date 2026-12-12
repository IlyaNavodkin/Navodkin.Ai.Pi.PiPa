import { createHash, randomUUID } from 'node:crypto';
import { lstat, link, mkdir, open, opendir, realpath, unlink } from 'node:fs/promises';
import { join, relative } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  ARTIFACT_BLOB_DIRECTORY, ARTIFACT_PAGE_SIZE, artifactBlobPath, isArtifactHash, MAX_ARTIFACT_BYTES, MAX_ARTIFACT_PROFILE_BYTES, MAX_ARTIFACTS_PER_PROFILE,
  type ArtifactCaptureRequest, type ArtifactCaptureResult, type ArtifactFile, type ArtifactListRequest,
  type ArtifactMetadata, type ArtifactMime, type ArtifactPage, type ArtifactPreview, type ArtifactPreviewRequest,
  type ArtifactReadRequest, type ArtifactReadResult, type ArtifactScope,
} from '../contracts/artifacts';
import { MAX_PROJECT_PREVIEW_BYTES } from '../contracts/files';
import { checkProjectPath, readProjectBytes, textPreview } from './project-files';
import { RequestError } from './request-error';

export { ARTIFACT_BLOB_DIRECTORY } from '../contracts/artifacts';
export const ARTIFACT_SCHEMA_VERSION = 19;
const maxCaptures = 4;
const maxInteractiveReads = 4;
const maxReconcileEntries = MAX_ARTIFACTS_PER_PROFILE * 2;
const blobPattern = /^([a-f0-9]{64})\.blob$/;
const stagePattern = /^\.artifact-stage-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export interface ArtifactHost {
  projectRoot(projectId: string): string;
  validateScope(projectId: string, scope: ArtifactScope): void;
  transaction<T>(operation: () => T): T;
}

export interface ArtifactBackupEntry {
  path: string;
  sha256: string;
  sizeBytes: number;
}

type CaptureJob = { fingerprint: string; done: Promise<ArtifactCaptureResult> };
type ArtifactBytes = { status: 'ok'; bytes: Uint8Array } | { status: 'unavailable' | 'corrupt' };
type InteractiveArtifactBytes = ArtifactBytes | { status: 'busy' };
type CheckedDirectory = Extract<Awaited<ReturnType<typeof checkProjectPath>>, { status: 'ok' }>;
type ArtifactRow = ArtifactFile & {
  id: string;
  projectId: string;
  segments: string;
  runId: string | null;
  activationId: string | null;
  turnId: string | null;
  createdAt: string;
  fingerprint: string;
};
const columns = `a.id, a.project_id AS projectId, a.segments, a.run_id AS runId, a.activation_id AS activationId,
  a.turn_id AS turnId, a.created_at AS createdAt, a.fingerprint, b.sha256, b.size_bytes AS sizeBytes, b.mime`;

export function migrateArtifacts(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE artifact_blobs (
      sha256 TEXT PRIMARY KEY NOT NULL CHECK (length(sha256) = 64),
      size_bytes INTEGER NOT NULL CHECK (size_bytes BETWEEN 0 AND 4194304),
      mime TEXT NOT NULL CHECK (mime IN ('text/plain','application/octet-stream'))
    );
    CREATE TABLE artifacts (
      id TEXT PRIMARY KEY NOT NULL,
      project_id TEXT NOT NULL REFERENCES projects(id),
      segments TEXT NOT NULL CHECK (json_valid(segments)),
      run_id TEXT REFERENCES workflow_runs(id),
      activation_id TEXT REFERENCES workflow_activations(id),
      turn_id TEXT REFERENCES turns(id),
      sha256 TEXT NOT NULL REFERENCES artifact_blobs(sha256),
      request_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64),
      created_at TEXT NOT NULL,
      UNIQUE (project_id, request_id),
      CHECK ((run_id IS NULL) = (activation_id IS NULL)),
      CHECK (run_id IS NOT NULL OR turn_id IS NULL)
    );
    CREATE INDEX artifacts_by_project ON artifacts(project_id, run_id);
    CREATE INDEX artifacts_by_blob ON artifacts(sha256);
  `);
}

function hash(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function artifactMime(bytes: Uint8Array): ArtifactMime {
  return textPreview(bytes).status === 'ok' ? 'text/plain' : 'application/octet-stream';
}

function describeFile(bytes: Uint8Array): ArtifactFile {
  return { sha256: hash(bytes), sizeBytes: bytes.length, mime: artifactMime(bytes) };
}

function metadata(row: ArtifactRow): ArtifactMetadata {
  const { id, projectId, sha256, sizeBytes, mime, createdAt, runId, activationId, turnId } = row;
  const scope = runId && activationId ? { runId, activationId, ...(turnId ? { turnId } : {}) } : undefined;
  return {
    id, projectId, sha256, sizeBytes, mime, createdAt, segments: JSON.parse(row.segments) as string[],
    ...(scope ? { scope } : {}),
  };
}

function filesystemError(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}

function captured(artifact: ArtifactMetadata): ArtifactCaptureResult {
  return { kind: 'artifact_capture', status: 'stored', artifact };
}

function sameDirectory(first: CheckedDirectory, next: CheckedDirectory | undefined): boolean {
  return next !== undefined && first.path === next.path && first.stats.ino !== 0n &&
    first.stats.ino === next.stats.ino && first.stats.dev === next.stats.dev;
}

export class Artifacts {
  private readonly capturing = new Map<string, CaptureJob>();
  private readonly previews = new Set<Promise<ArtifactPreview>>();
  private readonly interactiveReads = new Map<string, Promise<ArtifactBytes>>();
  private writing: Promise<unknown> = Promise.resolve();
  private reconciling?: ReturnType<Artifacts['reconcileOrphans']>;

  constructor(private readonly db: DatabaseSync, private readonly profile: string, private readonly host: ArtifactHost) {}

  get inProgress(): boolean { return this.capturing.size > 0 || this.reconciling !== undefined; }

  async settle(): Promise<void> {
    await Promise.allSettled([...this.previews, ...[...this.capturing.values()].map(item => item.done),
      ...this.interactiveReads.values(), this.reconciling]);
  }

  preview(request: ArtifactPreviewRequest): Promise<ArtifactPreview> {
    if (this.previews.size >= maxCaptures) return Promise.resolve({ kind: 'artifact_preview', status: 'busy' });
    const root = this.projectRoot(request);
    const job = readProjectBytes(root, request.segments, MAX_ARTIFACT_BYTES).then((result): ArtifactPreview => {
      if (result.status !== 'ok') return { kind: 'artifact_preview', status: result.status };
      const { bytes } = result;
      const preview = bytes.length <= MAX_PROJECT_PREVIEW_BYTES ? textPreview(bytes) : undefined;
      const file: ArtifactFile = { sha256: hash(bytes), sizeBytes: bytes.length,
        mime: preview ? (preview.status === 'ok' ? 'text/plain' : 'application/octet-stream') : artifactMime(bytes) };
      return { kind: 'artifact_preview', status: 'ready', file, ...(preview?.status === 'ok' ? { text: preview.text } : {}) };
    }).finally(() => { this.previews.delete(job); });
    this.previews.add(job);
    return job;
  }

  capture(request: ArtifactCaptureRequest, signal?: AbortSignal): Promise<ArtifactCaptureResult> {
    const { projectId, requestId, expectedSha256, segments, scope } = request;
    const fingerprint = hash(JSON.stringify([segments, expectedSha256, scope?.runId, scope?.activationId, scope?.turnId]));
    const previous = this.receipt(projectId, requestId, fingerprint);
    if (previous) return Promise.resolve(captured(previous));
    const key = projectId + '/' + requestId;
    const running = this.capturing.get(key);
    if (running) {
      if (running.fingerprint !== fingerprint) throw new RequestError('Конфликт requestId сохранения артефакта.');
      return running.done;
    }
    if (this.capturing.size >= maxCaptures) return Promise.resolve({ kind: 'artifact_capture', status: 'busy' });
    const root = this.projectRoot(request);
    const input = { ...request, segments: [...segments], ...(scope ? { scope: { ...scope } } : {}) };
    const done = this.captureFile(input, root, fingerprint, signal).finally(() => { this.capturing.delete(key); });
    this.capturing.set(key, { fingerprint, done });
    return done;
  }

  list({ projectId, runId, before }: ArtifactListRequest): ArtifactPage {
    this.host.projectRoot(projectId);
    const filter = runId === undefined ? 'a.project_id = ?' : 'a.project_id = ? AND a.run_id = ?';
    const scope = runId === undefined ? [projectId] : [projectId, runId];
    let cursor = '';
    let args: Array<string | number> = scope;
    if (before) {
      const row = this.db.prepare(`SELECT a.rowid FROM artifacts a WHERE ${filter} AND a.id = ?`).get(...scope, before);
      if (typeof row?.rowid !== 'number') throw new RequestError('Страница артефактов больше недоступна.');
      cursor = 'AND a.rowid < ?';
      args = [...scope, row.rowid];
    }
    const rows = this.db.prepare(`SELECT ${columns} FROM artifacts a JOIN artifact_blobs b ON b.sha256 = a.sha256
      WHERE ${filter} ${cursor} ORDER BY a.rowid DESC LIMIT ?`).all(...args, ARTIFACT_PAGE_SIZE + 1) as unknown as ArtifactRow[];
    const artifacts = rows.slice(0, ARTIFACT_PAGE_SIZE).map(metadata);
    return { kind: 'artifact_page', artifacts, ...(rows.length > ARTIFACT_PAGE_SIZE ? { nextBefore: artifacts.at(-1)!.id } : {}) };
  }

  async read({ projectId, artifactId }: ArtifactReadRequest): Promise<ArtifactReadResult> {
    const artifact = this.find(projectId, artifactId);
    const content = await this.readInteractively(artifact);
    const result = { kind: 'artifact_read' as const, artifact };
    if (content.status !== 'ok') return { ...result, status: content.status };
    if (artifact.mime !== 'text/plain') return { ...result, status: 'binary' };
    if (artifact.sizeBytes > MAX_PROJECT_PREVIEW_BYTES) return { ...result, status: 'too_large' };
    const preview = textPreview(content.bytes);
    return preview.status === 'ok' ? { ...result, status: 'text', text: preview.text } : { ...result, status: 'corrupt' };
  }

  async readExport(projectId: string, artifactId: string): Promise<InteractiveArtifactBytes & { artifact: ArtifactMetadata }> {
    const artifact = this.find(projectId, artifactId);
    return { ...await this.readInteractively(artifact), artifact };
  }

  backupEntries(): ArtifactBackupEntry[] {
    const rows = this.db.prepare(`SELECT sha256, size_bytes AS sizeBytes FROM artifact_blobs b
      WHERE EXISTS (SELECT 1 FROM artifacts a WHERE a.sha256 = b.sha256) ORDER BY sha256 LIMIT ?`)
      .all(MAX_ARTIFACTS_PER_PROFILE + 1) as unknown as Array<Omit<ArtifactBackupEntry, 'path'>>;
    if (rows.length > MAX_ARTIFACTS_PER_PROFILE || rows.some(row => !isArtifactHash(row.sha256))) {
      throw new RequestError('Хранилище артефактов содержит неподдерживаемые записи.');
    }
    return rows.map(({ sha256, sizeBytes }) => ({ path: artifactBlobPath(sha256), sha256, sizeBytes }));
  }

  async readBackupBlob(entry: ArtifactBackupEntry): Promise<ArtifactBytes> {
    if (!isArtifactHash(entry.sha256) || entry.path !== artifactBlobPath(entry.sha256) ||
        !this.db.prepare(`SELECT 1 FROM artifact_blobs b WHERE b.sha256 = ? AND b.size_bytes = ?
          AND EXISTS (SELECT 1 FROM artifacts a WHERE a.sha256 = b.sha256)`).get(entry.sha256, entry.sizeBytes)) return { status: 'unavailable' };
    return this.readBlob(entry);
  }

  reconcileOrphans(): Promise<{ removed: number; truncated: boolean }> {
    if (this.reconciling) return this.reconciling;
    const job = this.serialWrite(() => this.sweepOrphans()).finally(() => { this.reconciling = undefined; });
    this.reconciling = job;
    return job;
  }

  private projectRoot({ projectId, scope }: ArtifactPreviewRequest | ArtifactCaptureRequest): string {
    const root = this.host.projectRoot(projectId);
    if (scope) this.host.validateScope(projectId, scope);
    return root;
  }

  private receipt(projectId: string, requestId: string, fingerprint: string): ArtifactMetadata | undefined {
    const row = this.db.prepare(`SELECT ${columns} FROM artifacts a JOIN artifact_blobs b ON b.sha256 = a.sha256
      WHERE a.project_id = ? AND a.request_id = ?`).get(projectId, requestId) as ArtifactRow | undefined;
    if (!row) return;
    if (row.fingerprint !== fingerprint) throw new RequestError('Конфликт requestId сохранения артефакта.');
    return metadata(row);
  }

  private find(projectId: string, artifactId: string): ArtifactMetadata {
    const row = this.db.prepare(`SELECT ${columns} FROM artifacts a JOIN artifact_blobs b ON b.sha256 = a.sha256
      WHERE a.project_id = ? AND a.id = ?`).get(projectId, artifactId) as ArtifactRow | undefined;
    if (!row) throw new RequestError('Артефакт не найден в выбранном проекте.');
    return metadata(row);
  }

  private serialWrite<T>(operation: () => Promise<T>): Promise<T> {
    const job = this.writing.then(operation);
    this.writing = job.catch(() => undefined);
    return job;
  }

  private async captureFile(request: ArtifactCaptureRequest, root: string, fingerprint: string, signal?: AbortSignal): Promise<ArtifactCaptureResult> {
    signal?.throwIfAborted();
    const data = await readProjectBytes(root, request.segments, MAX_ARTIFACT_BYTES);
    if (data.status !== 'ok') return { kind: 'artifact_capture', status: data.status };
    const file = describeFile(data.bytes);
    if (file.sha256 !== request.expectedSha256) return { kind: 'artifact_capture', status: 'changed' };
    return this.serialWrite(async () => {
      const previous = this.receipt(request.projectId, request.requestId, fingerprint);
      if (previous) return captured(previous);
      signal?.throwIfAborted();
      if (!this.withinQuota(file)) return { kind: 'artifact_capture', status: 'limit' };
      if (!await this.publish(file, data.bytes)) return { kind: 'artifact_capture', status: 'storage_failed' };
      signal?.throwIfAborted();
      return this.host.transaction(() => this.remember(request, fingerprint, file));
    });
  }

  private withinQuota(file: ArtifactFile): boolean {
    const total = Number(this.db.prepare('SELECT count(*) AS total FROM artifacts').get()?.total);
    if (total >= MAX_ARTIFACTS_PER_PROFILE) return false;
    if (this.db.prepare('SELECT 1 FROM artifact_blobs WHERE sha256 = ?').get(file.sha256)) return true;
    const size = Number(this.db.prepare('SELECT coalesce(sum(size_bytes), 0) AS size FROM artifact_blobs').get()?.size);
    return size + file.sizeBytes <= MAX_ARTIFACT_PROFILE_BYTES;
  }

  private remember(request: ArtifactCaptureRequest, fingerprint: string, file: ArtifactFile): ArtifactCaptureResult {
    const { projectId, segments, scope, requestId } = request;
    const previous = this.receipt(projectId, requestId, fingerprint);
    if (previous) return captured(previous);
    if (scope) this.host.validateScope(projectId, scope);
    if (!this.withinQuota(file)) return { kind: 'artifact_capture', status: 'limit' };
    this.db.prepare('INSERT INTO artifact_blobs (sha256, size_bytes, mime) VALUES (?, ?, ?) ON CONFLICT(sha256) DO NOTHING')
      .run(file.sha256, file.sizeBytes, file.mime);
    if (!this.db.prepare('SELECT 1 FROM artifact_blobs WHERE sha256 = ? AND size_bytes = ? AND mime = ?')
      .get(file.sha256, file.sizeBytes, file.mime)) return { kind: 'artifact_capture', status: 'storage_failed' };
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    this.db.prepare(`INSERT INTO artifacts (id, project_id, segments, run_id, activation_id, turn_id, sha256, request_id, fingerprint, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, projectId, JSON.stringify(segments), scope?.runId ?? null, scope?.activationId ?? null, scope?.turnId ?? null,
        file.sha256, requestId, fingerprint, createdAt);
    return captured({ id, projectId, segments, ...(scope ? { scope } : {}), createdAt, ...file });
  }

  private readInteractively(file: ArtifactMetadata): Promise<InteractiveArtifactBytes> {
    const key = file.sha256 + ':' + file.sizeBytes;
    const pending = this.interactiveReads.get(key);
    if (pending) return pending;
    if (this.interactiveReads.size >= maxInteractiveReads) return Promise.resolve({ status: 'busy' });
    const reading = this.readBlob(file).finally(() => { this.interactiveReads.delete(key); });
    this.interactiveReads.set(key, reading);
    return reading;
  }

  private async readBlob({ sha256, sizeBytes }: Pick<ArtifactFile, 'sha256' | 'sizeBytes'>): Promise<ArtifactBytes> {
    if (!isArtifactHash(sha256) || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0 || sizeBytes > MAX_ARTIFACT_BYTES) return { status: 'corrupt' };
    const data = await readProjectBytes(this.profile, [ARTIFACT_BLOB_DIRECTORY, sha256 + '.blob'], MAX_ARTIFACT_BYTES);
    if (data.status !== 'ok') return { status: data.status === 'not_found' || data.status === 'unreadable' ? 'unavailable' : 'corrupt' };
    return data.bytes.length === sizeBytes && hash(data.bytes) === sha256 ? data : { status: 'corrupt' };
  }

  private async directory(create: boolean): Promise<CheckedDirectory | undefined> {
    if (create) {
      const profile = await checkProjectPath(this.profile, []);
      if (profile.status !== 'ok' || !profile.stats.isDirectory()) return;
      try { await mkdir(join(profile.path, ARTIFACT_BLOB_DIRECTORY), { mode: 0o700 }); }
      catch (error) { if (!filesystemError(error, 'EEXIST')) throw error; }
    }
    const checked = await checkProjectPath(this.profile, [ARTIFACT_BLOB_DIRECTORY]);
    return checked.status === 'ok' && checked.stats.isDirectory() ? checked : undefined;
  }

  private async publish(file: ArtifactFile, bytes: Uint8Array): Promise<boolean> {
    const current = await this.readBlob(file);
    if (current.status === 'ok') return true;
    if (current.status === 'corrupt') return false;
    let directory: CheckedDirectory | undefined;
    let staging: string | undefined;
    try {
      directory = await this.directory(true);
      if (!directory) return false;
      const target = join(directory.path, file.sha256 + '.blob');
      const candidate = join(directory.path, '.artifact-stage-' + randomUUID());
      const handle = await open(candidate, 'wx', 0o600);
      staging = candidate;
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally { await handle.close(); }
      if (!sameDirectory(directory, await this.directory(false))) return false;
      try { await link(staging, target); }
      catch (error) { if (!filesystemError(error, 'EEXIST')) return false; }
      if (!sameDirectory(directory, await this.directory(false))) return false;
      await unlink(staging);
      staging = undefined;
      return (await this.readBlob(file)).status === 'ok';
    } catch { return false; }
    finally {
      if (staging && directory && sameDirectory(directory, await this.directory(false).catch(() => undefined))) {
        await unlink(staging).catch(() => undefined);
      }
    }
  }

  private async sweepOrphans(): Promise<{ removed: number; truncated: boolean }> {
    const directory = await this.directory(false);
    if (!directory) return { removed: 0, truncated: false };
    const initial = directory.stats;
    const entries = await opendir(directory.path);
    let removed = 0;
    let seen = 0;
    try {
      for (let entry = await entries.read(); entry; entry = await entries.read()) {
        if (++seen > maxReconcileEntries) return { removed, truncated: true };
        if (!entry.isFile()) continue;
        const digest = blobPattern.exec(entry.name)?.[1];
        if (digest ? this.db.prepare('SELECT 1 FROM artifact_blobs WHERE sha256 = ?').get(digest) : !stagePattern.test(entry.name)) continue;
        const path = join(directory.path, entry.name);
        const current = await lstat(directory.path, { bigint: true });
        if (current.dev !== initial.dev || current.ino !== initial.ino || relative(directory.path, await realpath(directory.path)) !== '') {
          return { removed, truncated: true };
        }
        const stat = await lstat(path, { bigint: true }).catch(() => undefined);
        if (!stat?.isFile()) continue;
        try { await unlink(path); removed++; }
        catch { /* Leave an unremovable orphan for a later maintenance pass. */ }
      }
      return { removed, truncated: false };
    } finally { await entries.close(); }
  }
}
