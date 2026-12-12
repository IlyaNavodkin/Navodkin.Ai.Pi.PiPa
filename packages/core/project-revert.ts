import { createHash, randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { link, lstat, mkdir, open, rename, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Project } from '../contracts';
import { isProjectPathShape, MAX_PROJECT_PREVIEW_BYTES } from '../contracts/files';
import { isProjectRevertRequest, isRevertPath, type ProjectRevertPreview, type ProjectRevertResult } from '../contracts/project-revert';
import { readProjectIndexBlob } from './project-diff';
import { checkProjectPath, readProjectBytes, textPreview } from './project-files';

const previewLifetimeMs = 5 * 60_000;
const maximumPreviews = 32;
const maximumReads = 2;
const changed = 'Файл или его версия в индексе изменились. Подготовьте новый предпросмотр.';
const unsupported = 'Восстановление доступно для обычного отслеживаемого файла UTF-8 до 128 КиБ.';
const uncertain = 'Исход восстановления не подтверждён. Проверьте файл и сохранённую копию перед дальнейшими изменениями.';
const recordedColumns = 'project_id AS projectId, preview_id AS previewId, request_id AS requestId, path, before_hash AS beforeSha256, after_hash AS afterSha256, status, message, recovery_path AS recoveryPath';
const selectJournal = 'SELECT ' + recordedColumns + ' FROM project_file_reverts WHERE ';

interface FileVersion { bytes: Uint8Array; sha256: string; lineage: BigIntStats[]; stats: BigIntStats }
interface Preview {
  projectId: string; segments: string[]; oid: string; beforeSha256: string; afterSha256: string;
  lineage: BigIntStats[]; expiresAt: number;
}
type JournalStatus = ProjectRevertResult['status'] | 'prepared' | 'moving';
interface Journal {
  projectId: string; previewId: string; requestId: string; path: string; beforeSha256: string; afterSha256: string;
  status: JournalStatus; message: string | null; recoveryPath: string | null;
}

export function migrateProjectReverts(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE project_file_reverts (
      project_id TEXT NOT NULL REFERENCES projects(id),
      preview_id TEXT NOT NULL UNIQUE,
      request_id TEXT NOT NULL,
      path TEXT NOT NULL,
      before_hash TEXT NOT NULL CHECK (length(before_hash) = 64),
      after_hash TEXT NOT NULL CHECK (length(after_hash) = 64),
      status TEXT NOT NULL CHECK (status IN ('prepared','moving','applied','conflict','failed','unknown')),
      message TEXT,
      recovery_path TEXT,
      PRIMARY KEY (project_id, request_id)
    );
    CREATE INDEX project_file_reverts_path ON project_file_reverts(project_id, path);
    PRAGMA user_version = 13;
  `);
}

function hash(bytes: Uint8Array): string { return createHash('sha256').update(bytes).digest('hex'); }

function identity(one: BigIntStats, other: BigIntStats): boolean {
  return one.ino !== 0n && one.ino === other.ino && one.dev === other.dev;
}

function sameLineage(one: BigIntStats[], other: BigIntStats[]): boolean {
  return one.length === other.length && one.every((stats, index) => identity(stats, other[index]));
}

function version(one: BigIntStats, other: BigIntStats): boolean {
  return identity(one, other) && one.size === other.size && one.mtimeNs === other.mtimeNs &&
    one.ctimeNs === other.ctimeNs && one.nlink === other.nlink;
}

async function fileVersion(root: string, segments: string[]): Promise<FileVersion | undefined> {
  const before = await checkProjectPath(root, segments);
  if (before.status !== 'ok' || !before.stats.isFile() || before.stats.nlink !== 1n) return undefined;
  const output = await readProjectBytes(root, segments, MAX_PROJECT_PREVIEW_BYTES);
  if (output.status !== 'ok') return undefined;
  const after = await checkProjectPath(root, segments);
  if (after.status !== 'ok' || !sameLineage(before.lineage, after.lineage) || !version(before.stats, after.stats)) return undefined;
  return { bytes: output.bytes, sha256: hash(output.bytes), lineage: after.lineage, stats: after.stats };
}

function previewStatus(
  status: Exclude<ProjectRevertPreview['status'], 'ready'>, message: string, recoveryPath?: string,
): ProjectRevertPreview {
  return { kind: 'file_revert_preview', status, message, ...(recoveryPath ? { recoveryPath } : {}) };
}

function result(status: ProjectRevertResult['status'], message: string, recoveryPath?: string): ProjectRevertResult {
  return { kind: 'file_revert_result', status, message, ...(recoveryPath ? { recoveryPath } : {}) };
}

function errno(error: unknown): unknown { return error instanceof Error && 'code' in error ? error.code : undefined; }

function stageSegments(path: string[], previewId: string): string[] {
  return [...path.slice(0, -1), '.pi-pa-revert-' + previewId];
}

export function revertOriginalSegments(path: string[], previewId: string): string[] {
  return [...stageSegments(path, previewId), 'original'];
}

async function writeStagedFile(path: string, bytes: Uint8Array, mode: bigint): Promise<BigIntStats> {
  const output = await open(path, 'wx', Number(mode & 0o777n));
  try {
    await output.writeFile(bytes);
    await output.sync();
    return await output.stat({ bigint: true });
  } finally { await output.close(); }
}

async function removeOwnedFile(path: string, stats: BigIntStats | undefined) {
  if (!stats) return;
  const current = await lstat(path, { bigint: true }).catch(() => undefined);
  if (current?.isFile() && identity(stats, current)) await unlink(path).catch(() => undefined);
}

export class ProjectReverts {
  private readonly previews = new Map<string, Preview>();
  private readonly jobs = new Map<string, { previewId: string; done: Promise<ProjectRevertResult> }>();
  private readonly reads = new Set<Promise<unknown>>();
  private readonly locked = new Set<string>();
  private readonly reconciling = new Map<string, number>();

  constructor(private readonly db: DatabaseSync, private readonly getProject: (id: string) => Project) {}

  get inProgress(): boolean { return this.jobs.size > 0 || this.reads.size > 0; }

  isRecoveryBusy(projectId: string, path: string): boolean {
    const key = projectId + ':' + path;
    return this.locked.has(key) || this.reconciling.has(key);
  }

  async settle(): Promise<void> {
    await Promise.allSettled([...this.reads, ...[...this.jobs.values()].map(item => item.done)]);
  }

  private trackRead<T>(task: Promise<T>): Promise<T> {
    const tracked = task.finally(() => { this.reads.delete(tracked); });
    this.reads.add(tracked);
    return tracked;
  }

  async preview(projectId: string, segments: string[], signal: AbortSignal): Promise<ProjectRevertPreview> {
    if (!isRevertPath(segments)) return previewStatus('unsupported', unsupported);
    if (this.reads.size + this.jobs.size >= maximumReads) return previewStatus('conflict', 'Дождитесь окончания другого восстановления.');
    return this.trackRead(this.preparePreview(projectId, segments, signal));
  }

  private async preparePreview(projectId: string, segments: string[], signal: AbortSignal): Promise<ProjectRevertPreview> {
    try {
      const { root } = this.getProject(projectId);
      const path = segments.join('/');
      if (this.locked.has(projectId + ':' + path)) return previewStatus('conflict', 'Файл уже восстанавливается.');
      const interrupted = this.unresolved(projectId, path);
      if (interrupted) {
        const outcome = await this.reconcile(root, interrupted);
        if (outcome.status === 'unknown') return previewStatus('recovery', outcome.message, outcome.recoveryPath);
      }
      const id = randomUUID();
      if (!isProjectPathShape([...stageSegments(segments, id), 'replacement'])) return previewStatus('unsupported', unsupported);
      const current = await fileVersion(root, segments);
      if (!current || textPreview(current.bytes).status !== 'ok') return previewStatus('unsupported', unsupported);
      const indexed = await readProjectIndexBlob(root, segments, signal, current.bytes);
      if (indexed.status === 'changed') return previewStatus('conflict', changed);
      if (indexed.status === 'failed') return previewStatus('failed', 'Не удалось прочитать файл из индекса Git.');
      if (indexed.status !== 'ok' || textPreview(indexed.bytes).status !== 'ok') return previewStatus('unsupported', unsupported);
      if (!indexed.patch) return previewStatus('unchanged', 'Содержимое файла уже совпадает с индексом Git.');
      const actual = await checkProjectPath(root, segments);
      if (actual.status !== 'ok' || !sameLineage(current.lineage, actual.lineage) || !version(current.stats, actual.stats)) {
        return previewStatus('conflict', changed);
      }
      const now = Date.now();
      for (const [key, item] of this.previews) if (item.expiresAt <= now) this.previews.delete(key);
      const oldest = this.previews.keys().next().value;
      if (this.previews.size >= maximumPreviews && oldest) this.previews.delete(oldest);
      const preview = {
        projectId, segments: [...segments], oid: indexed.oid, beforeSha256: current.sha256,
        afterSha256: hash(indexed.bytes), lineage: current.lineage, expiresAt: now + previewLifetimeMs,
      };
      this.previews.set(id, preview);
      return {
        kind: 'file_revert_preview', status: 'ready', previewId: id, segments: preview.segments,
        beforeSha256: preview.beforeSha256, afterSha256: preview.afterSha256, patch: indexed.patch, expiresAt: preview.expiresAt,
      };
    } catch { return previewStatus('failed', 'Не удалось подготовить предпросмотр восстановления.'); }
  }

  apply(projectId: string, previewId: string, requestId: string, signal: AbortSignal): Promise<ProjectRevertResult> | ProjectRevertResult {
    if (!isProjectRevertRequest({ type: 'project.revert.apply', projectId, previewId, requestId })) {
      return result('failed', 'Недопустимый запрос на восстановление.');
    }
    const key = projectId + ':' + requestId;
    const active = this.jobs.get(key);
    if (active) return active.previewId === previewId ? active.done : result('failed', 'Идентификатор уже использован для другого предпросмотра.');
    const repeated = this.lookup(projectId, requestId);
    if (repeated) {
      if (repeated.previewId !== previewId) return result('failed', 'Идентификатор уже использован для другого предпросмотра.');
      return this.trackRead(this.reconcile(this.getProject(projectId).root, repeated));
    }
    const preview = this.previews.get(previewId);
    if (!preview || preview.projectId !== projectId || preview.expiresAt <= Date.now()) {
      return result('failed', 'Предпросмотр недоступен. Подготовьте новый предпросмотр восстановления.');
    }
    const path = preview.segments.join('/');
    const lock = projectId + ':' + path;
    if (this.locked.has(lock) || this.reads.size + this.jobs.size >= maximumReads) {
      return result('conflict', 'Дождитесь окончания другого восстановления.');
    }
    const { root } = this.getProject(projectId);
    const interrupted = this.unresolved(projectId, path);
    if (interrupted) {
      return this.trackRead(this.reconcile(root, interrupted)).then(outcome =>
        outcome.status === 'unknown' ? outcome : result('conflict', changed));
    }
    const row: Journal = {
      projectId, previewId, requestId, path, beforeSha256: preview.beforeSha256, afterSha256: preview.afterSha256,
      status: 'prepared', message: null, recoveryPath: null,
    };
    this.db.prepare(`INSERT INTO project_file_reverts
      (project_id, preview_id, request_id, path, before_hash, after_hash, status) VALUES (?, ?, ?, ?, ?, ?, 'prepared')`)
      .run(projectId, previewId, requestId, path, row.beforeSha256, row.afterSha256);
    for (const [id, pending] of this.previews) {
      if (pending.projectId === projectId && pending.segments.join('/') === path) this.previews.delete(id);
    }
    this.locked.add(lock);
    const done = this.execute(root, row, preview, signal).then(outcome => this.finish(row, outcome)).finally(() => {
      this.jobs.delete(key);
      this.locked.delete(lock);
    });
    this.jobs.set(key, { previewId, done });
    return done;
  }

  private lookup(projectId: string, requestId: string): Journal | undefined {
    return this.db.prepare(selectJournal + 'project_id = ? AND request_id = ?').get(projectId, requestId) as Journal | undefined;
  }

  private unresolved(projectId: string, path: string): Journal | undefined {
    return this.db.prepare(selectJournal + "project_id = ? AND path = ? AND status IN ('prepared','moving','unknown') ORDER BY rowid DESC LIMIT 1")
      .get(projectId, path) as Journal | undefined;
  }

  private finish(row: Journal, outcome: ProjectRevertResult): ProjectRevertResult {
    const update = this.db.prepare(`UPDATE project_file_reverts SET status = ?, message = ?, recovery_path = ?
      WHERE project_id = ? AND request_id = ? AND status IN ('prepared','moving')`);
    const saved = update.run(outcome.status, outcome.message, outcome.recoveryPath ?? null, row.projectId, row.requestId);
    if (saved.changes === 1) return outcome;
    const current = this.lookup(row.projectId, row.requestId);
    if (!current || current.status === 'moving' || current.status === 'prepared') return result('unknown', uncertain);
    return result(current.status, current.message ?? uncertain, current.recoveryPath ?? undefined);
  }

  private async reconcile(root: string, row: Journal): Promise<ProjectRevertResult> {
    const key = row.projectId + ':' + row.path;
    this.reconciling.set(key, (this.reconciling.get(key) ?? 0) + 1);
    try { return await this.verifyJournal(root, row); }
    finally {
      const active = this.reconciling.get(key) ?? 1;
      if (active > 1) this.reconciling.set(key, active - 1);
      else this.reconciling.delete(key);
    }
  }

  private async verifyJournal(root: string, row: Journal): Promise<ProjectRevertResult> {
    if (row.status === 'prepared') return this.finish(row, result('failed', 'Восстановление остановлено до изменения файла.'));
    if (row.status !== 'moving') return result(row.status, row.message ?? uncertain, row.recoveryPath ?? undefined);
    const segments = row.path.split('/');
    if (!isRevertPath(segments) || !isProjectRevertRequest({
      type: 'project.revert.apply', projectId: row.projectId, previewId: row.previewId, requestId: row.requestId,
    })) return this.finish(row, result('unknown', uncertain));
    const recoverySegments = revertOriginalSegments(segments, row.previewId);
    const recoveryPath = recoverySegments.join('/');
    const [current, saved, savedPath] = await Promise.all([
      fileVersion(root, segments), fileVersion(root, recoverySegments), checkProjectPath(root, recoverySegments),
    ]);
    if (current?.sha256 === row.afterSha256 && saved?.sha256 === row.beforeSha256) {
      return this.finish(row, result('applied', 'Файл восстановлен из индекса Git.', recoveryPath));
    }
    if (current?.sha256 === row.beforeSha256 && savedPath.status === 'not_found') {
      return this.finish(row, result('failed', 'Изменение файла не было подтверждено.'));
    }
    return this.finish(row, result('unknown', uncertain, savedPath.status === 'ok' ? recoveryPath : undefined));
  }

  private async execute(root: string, row: Journal, preview: Preview, signal: AbortSignal): Promise<ProjectRevertResult> {
    const { segments } = preview;
    const path = join(root, ...segments);
    const stage = stageSegments(segments, row.previewId);
    const directory = join(root, ...stage);
    const originalParts = revertOriginalSegments(segments, row.previewId);
    const original = join(root, ...originalParts);
    const recoveryPath = originalParts.join('/');
    const replacementParts = [...stage, 'replacement'];
    const replacement = join(root, ...replacementParts);
    let staging: BigIntStats | undefined;
    let stagedFile: BigIntStats | undefined;
    let moved = false;
    let dispatch = false;
    let stageIntact = async () => false;
    try {
      const current = await fileVersion(root, segments);
      if (!current || current.sha256 !== row.beforeSha256 || !sameLineage(preview.lineage, current.lineage)) return result('conflict', changed);
      const indexed = await readProjectIndexBlob(root, segments, signal);
      if (indexed.status === 'changed' || indexed.status === 'unsupported') return result('conflict', changed);
      if (indexed.status !== 'ok') return result('failed', 'Не удалось проверить файл в индексе Git.');
      if (indexed.oid !== preview.oid || hash(indexed.bytes) !== row.afterSha256) return result('conflict', changed);
      signal.throwIfAborted();
      const parent = current.lineage.slice(0, -1);
      const parentNow = await checkProjectPath(root, segments.slice(0, -1));
      if (parentNow.status !== 'ok' || !sameLineage(parent, parentNow.lineage)) return result('conflict', changed);
      await mkdir(directory, { mode: 0o700 });
      staging = await lstat(directory, { bigint: true });
      stageIntact = async () => {
        const actual = await checkProjectPath(root, stage);
        return actual.status === 'ok' && actual.stats.isDirectory() && sameLineage([...parent, staging!], actual.lineage);
      };
      if (!await stageIntact()) return result('conflict', changed);
      stagedFile = await writeStagedFile(replacement, indexed.bytes, current.stats.mode);
      const probe = join(directory, 'probe');
      try {
        await link(replacement, probe);
        await unlink(probe);
      } catch {
        return result('failed', 'Папка не поддерживает безопасную публикацию файла. Файл не изменён.');
      }
      const last = await fileVersion(root, segments);
      if (!last || !sameLineage(current.lineage, last.lineage) || !version(current.stats, last.stats) ||
          last.sha256 !== row.beforeSha256 || !await indexed.sameIndex() || !await stageIntact()) return result('conflict', changed);
      if ((await checkProjectPath(root, originalParts)).status !== 'not_found') return result('conflict', changed);
      signal.throwIfAborted();
      const decision = this.db.prepare("UPDATE project_file_reverts SET status = 'moving' WHERE project_id = ? AND request_id = ? AND status = 'prepared'")
        .run(row.projectId, row.requestId);
      if (decision.changes !== 1) return result('unknown', uncertain);
      dispatch = true;
      await rename(path, original);
      moved = true;
      const saved = await fileVersion(root, originalParts);
      if (!saved) return result('unknown', uncertain, recoveryPath);
      const staged = await fileVersion(root, replacementParts);
      if (saved.sha256 !== row.beforeSha256 || !identity(last.stats, saved.stats) || !await indexed.sameIndex() ||
          !staged || !identity(stagedFile, staged.stats) || staged.sha256 !== row.afterSha256) {
        return await this.restoreConflict(directory, path, recoveryPath, saved, stageIntact);
      }
      if (!await stageIntact()) return result('unknown', uncertain, recoveryPath);
      try { await link(replacement, path); }
      catch (error) {
        if (errno(error) === 'EEXIST') {
          return result('conflict', 'Другой процесс создал файл по этому пути. Обе версии сохранены.', recoveryPath);
        }
        if ((await checkProjectPath(root, segments)).status !== 'not_found') return result('unknown', uncertain, recoveryPath);
        return await this.restoreConflict(directory, path, recoveryPath, saved, stageIntact);
      }
      return result('applied', 'Файл восстановлен из индекса Git. Предыдущая версия сохранена.', recoveryPath);
    } catch {
      if (moved) return result('unknown', uncertain, recoveryPath);
      if (dispatch) {
        const saved = await checkProjectPath(root, originalParts);
        const current = await fileVersion(root, segments);
        if (saved.status !== 'not_found' || current?.sha256 !== row.beforeSha256) {
          return result('unknown', uncertain, saved.status === 'ok' ? recoveryPath : undefined);
        }
      }
      return result('failed', 'Не удалось применить восстановление файла.');
    } finally {
      if (staging && await stageIntact()) {
        await removeOwnedFile(replacement, stagedFile);
        if (!moved && !dispatch) await rmdir(directory).catch(() => undefined);
      }
    }
  }

  private async restoreConflict(
    directory: string, path: string, recoveryPath: string, saved: FileVersion, stageIntact: () => Promise<boolean>,
  ): Promise<ProjectRevertResult> {
    const rollback = join(directory, 'rollback');
    let stats: BigIntStats | undefined;
    try {
      if (!await stageIntact()) return result('unknown', uncertain, recoveryPath);
      stats = await writeStagedFile(rollback, saved.bytes, saved.stats.mode);
      if (!await stageIntact()) return result('unknown', uncertain, recoveryPath);
      await link(rollback, path);
      return result('conflict', 'Файл или индекс изменились перед восстановлением. Последняя версия файла сохранена.', recoveryPath);
    } catch (error) {
      if (errno(error) === 'EEXIST') return result('conflict', 'Другой процесс создал файл по этому пути. Обе версии сохранены.', recoveryPath);
      return result('unknown', uncertain, recoveryPath);
    } finally {
      if (await stageIntact()) await removeOwnedFile(rollback, stats);
    }
  }
}
