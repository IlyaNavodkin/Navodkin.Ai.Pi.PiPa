import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Project } from '../contracts';
import { isProjectWorktreeId, isProjectWorktreeRequest, type ProjectWorktree, type ProjectWorktreeCreate,
  type ProjectWorktreeFailure, type ProjectWorktreeJournalRejection, type ProjectWorktreeOwnership } from '../contracts/project-worktree';

export const PROJECT_WORKTREE_SCHEMA_VERSION = 24;
const LIST_LIMIT = 100;

export type ProjectWorktreeReplay = { kind: 'replayed'; worktree: ProjectWorktree }
  | { kind: 'rejected'; reason: 'invalid' | 'conflict' };

export type ProjectWorktreeReservation = { kind: 'reserved' | 'replayed'; worktree: ProjectWorktree }
  | { kind: 'rejected'; reason: ProjectWorktreeJournalRejection };

type WorktreeRow = ProjectWorktreeOwnership & {
  createdAt: string; updatedAt: string; status: ProjectWorktree['status']; projectId: string | null;
  failure: ProjectWorktreeFailure | null; reviewedAt: string | null;
};
type RequestRow = WorktreeRow & { previewHash: string };

const columns = `id AS worktreeId, source_project_id AS sourceProjectId, base_oid AS baseOid,
  status, failure, project_id AS projectId, created_at AS createdAt, updated_at AS updatedAt, reviewed_at AS reviewedAt`;
const unsettledStatus = "status = 'creating' OR (status = 'unknown' AND reviewed_at IS NULL)";

export function migrateProjectWorktrees(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE project_worktrees (
      id TEXT PRIMARY KEY NOT NULL CHECK (length(id) = 36),
      source_project_id TEXT NOT NULL REFERENCES projects(id),
      request_id TEXT NOT NULL UNIQUE CHECK (length(request_id) = 36),
      preview_hash TEXT NOT NULL CHECK (length(preview_hash) = 64 AND preview_hash NOT GLOB '*[^0-9a-f]*'),
      base_oid TEXT NOT NULL CHECK (length(base_oid) = 40 AND base_oid NOT GLOB '*[^0-9a-f]*'),
      status TEXT NOT NULL CHECK (status IN ('creating','ready','failed','unknown')),
      failure TEXT CHECK (failure IN ('stale','unsupported','git_unavailable','limit','cancelled','failed')),
      project_id TEXT UNIQUE REFERENCES projects(id),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      reviewed_at TEXT,
      CHECK ((status = 'ready') = (project_id IS NOT NULL)),
      CHECK ((status = 'failed') = (failure IS NOT NULL)),
      CHECK (reviewed_at IS NULL OR status = 'unknown'),
      CHECK (source_project_id <> project_id)
    );
    CREATE UNIQUE INDEX project_worktree_unsettled_by_source ON project_worktrees(source_project_id)
      WHERE ${unsettledStatus};
    CREATE INDEX project_worktree_by_source ON project_worktrees(source_project_id);
    PRAGMA user_version = ${PROJECT_WORKTREE_SCHEMA_VERSION};
  `);
}

function publicWorktree({ worktreeId, sourceProjectId, baseOid, status, failure, projectId, createdAt, updatedAt, reviewedAt }: WorktreeRow): ProjectWorktree {
  const data = { worktreeId, sourceProjectId, baseOid, createdAt, updatedAt };
  if (status === 'failed') {
    if (!failure) throw new Error('Failed worktree has no failure reason');
    return { ...data, status, failure };
  }
  if (status === 'unknown') return { ...data, status, ...(reviewedAt ? { reviewedAt } : {}) };
  if (status === 'creating') return { ...data, status };
  if (!projectId) throw new Error('Registered worktree has no project');
  return { ...data, status, projectId };
}

export class ProjectWorktrees {
  constructor(private readonly db: DatabaseSync, private readonly transaction: <T>(operation: () => T) => T) {}

  /** Exact replay is checked before a caller consults the ephemeral preview or performs any filesystem work. */
  lookup(request: ProjectWorktreeCreate): ProjectWorktreeReplay | undefined {
    if (!isProjectWorktreeRequest(request) || request.type !== 'project.worktree.create') return { kind: 'rejected', reason: 'invalid' };
    return this.lookupRequest(request, createHash('sha256').update(request.previewId).digest('hex'));
  }

  reserve(request: ProjectWorktreeCreate): ProjectWorktreeReservation {
    if (!isProjectWorktreeRequest(request) || request.type !== 'project.worktree.create') return { kind: 'rejected', reason: 'invalid' };
    const previewHash = createHash('sha256').update(request.previewId).digest('hex');
    return this.transaction(() => {
      const previous = this.lookupRequest(request, previewHash);
      if (previous) return previous;

      const { projectId: sourceProjectId, requestId, baseOid } = request;
      if (!this.db.prepare('SELECT 1 FROM projects WHERE id = ?').get(sourceProjectId)) {
        return { kind: 'rejected', reason: 'source_missing' };
      }
      const unsettled = this.db.prepare(`SELECT status FROM project_worktrees WHERE source_project_id = ?
        AND (${unsettledStatus})`).get(sourceProjectId);
      if (unsettled) return { kind: 'rejected', reason: unsettled.status === 'unknown' ? 'recovery_required' : 'source_busy' };

      const worktreeId = randomUUID();
      const now = new Date().toISOString();
      this.db.prepare(`INSERT INTO project_worktrees (id, source_project_id, request_id, preview_hash, base_oid,
        status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'creating', ?, ?)`)
        .run(worktreeId, sourceProjectId, requestId, previewHash, baseOid, now, now);
      return { kind: 'reserved', worktree: { worktreeId, sourceProjectId, baseOid, status: 'creating', createdAt: now, updatedAt: now } };
    });
  }

  /** The synchronous registration callback must use this connection and its open transaction. */
  finish(worktreeId: string, status: 'ready', register: () => Project): ProjectWorktree;
  finish(worktreeId: string, status: 'failed', failure?: ProjectWorktreeFailure): ProjectWorktree;
  finish(worktreeId: string, status: 'unknown'): ProjectWorktree;
  finish(worktreeId: string, status: 'ready' | 'failed' | 'unknown', detail?: (() => Project) | ProjectWorktreeFailure): ProjectWorktree {
    return this.transaction(() => {
      const row = this.db.prepare(`SELECT ${columns} FROM project_worktrees WHERE id = ?`).get(worktreeId) as WorktreeRow | undefined;
      if (!row) throw new Error('Worktree reservation not found');
      if (row.status === status) return publicWorktree(row);
      if (row.status !== 'creating') throw new Error('Worktree reservation already settled');

      let projectId: string | null = null;
      if (status === 'ready') {
        const project = typeof detail === 'function' ? detail() : undefined;
        if (!project || !isProjectWorktreeId(project.id) || project.id === row.sourceProjectId ||
            !this.db.prepare('SELECT 1 FROM projects WHERE id = ? AND root = ? AND title = ?').get(project.id, project.root, project.title)) {
          throw new Error('Invalid worktree project registration');
        }
        projectId = project.id;
      }
      const failure = status === 'failed' ? typeof detail === 'string' ? detail : 'failed' : null;
      const updatedAt = new Date().toISOString();
      this.db.prepare('UPDATE project_worktrees SET status = ?, failure = ?, project_id = ?, updated_at = ? WHERE id = ?')
        .run(status, failure, projectId, updatedAt, worktreeId);
      return publicWorktree({ ...row, status, failure, projectId, updatedAt });
    });
  }

  recover(): void {
    this.db.prepare("UPDATE project_worktrees SET status = 'unknown', updated_at = ? WHERE status = 'creating'")
      .run(new Date().toISOString());
  }

  review(sourceProjectId: string, worktreeId: string): ProjectWorktree | undefined {
    return this.transaction(() => {
      const row = this.db.prepare(`SELECT ${columns} FROM project_worktrees WHERE source_project_id = ? AND id = ? AND status = 'unknown'`)
        .get(sourceProjectId, worktreeId) as WorktreeRow | undefined;
      if (!row) return;
      if (row.reviewedAt !== null) return publicWorktree(row);
      const reviewedAt = new Date().toISOString();
      this.db.prepare('UPDATE project_worktrees SET reviewed_at = ? WHERE id = ?').run(reviewedAt, worktreeId);
      return publicWorktree({ ...row, reviewedAt });
    });
  }

  list(sourceProjectId: string): ProjectWorktree[] {
    const rows = this.db.prepare(`SELECT ${columns} FROM project_worktrees WHERE source_project_id = ? ORDER BY rowid DESC LIMIT ?`)
      .all(sourceProjectId, LIST_LIMIT) as unknown as WorktreeRow[];
    return rows.map(publicWorktree);
  }

  owns(projectId: string): ProjectWorktreeOwnership | undefined {
    const row = this.db.prepare(`SELECT source_project_id AS sourceProjectId, id AS worktreeId, base_oid AS baseOid
      FROM project_worktrees WHERE project_id = ? AND status = 'ready'`).get(projectId) as ProjectWorktreeOwnership | undefined;
    if (row) return { ...row };
  }

  private lookupRequest(request: ProjectWorktreeCreate, previewHash: string): ProjectWorktreeReplay | undefined {
    const row = this.db.prepare(`SELECT ${columns}, preview_hash AS previewHash FROM project_worktrees WHERE request_id = ?`)
      .get(request.requestId) as RequestRow | undefined;
    if (!row) return;
    if (row.sourceProjectId !== request.projectId || row.baseOid !== request.baseOid || row.previewHash !== previewHash) {
      return { kind: 'rejected', reason: 'conflict' };
    }
    return { kind: 'replayed', worktree: publicWorktree(row) };
  }
}
