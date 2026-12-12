import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isWorkflowCommentBody, MAX_WORKFLOW_COMMENT_LENGTH, MAX_WORKFLOW_COMMENTS, WORKFLOW_COMMENT_PAGE_SIZE,
  type WorkflowComment, type WorkflowCommentResult, type WorkflowCommentsPage } from '../contracts/workflow-comments';
import { RequestError } from './request-error';

const COMMENT_COLUMNS = 'id, run_id AS runId, body, created_at AS createdAt';

export function migrateWorkflowComments(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE workflow_comments (
      sequence INTEGER PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      run_id TEXT NOT NULL REFERENCES workflow_runs(id),
      request_id TEXT NOT NULL,
      body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND ${MAX_WORKFLOW_COMMENT_LENGTH}),
      created_at TEXT NOT NULL,
      UNIQUE (run_id, request_id)
    );
    CREATE INDEX workflow_comments_by_run ON workflow_comments(run_id, sequence);
    PRAGMA user_version = 14;
  `);
}

export class WorkflowComments {
  constructor(private readonly db: DatabaseSync, private readonly transaction: <T>(operation: () => T) => T) {}

  list(runId: string, before?: string): WorkflowCommentsPage {
    this.requireRun(runId);
    const parameters: Array<string | number | bigint> = [runId];
    if (before !== undefined) {
      const cursor = this.db.prepare('SELECT sequence FROM workflow_comments WHERE run_id = ? AND id = ?').get(runId, before)?.sequence;
      if (typeof cursor !== 'number' && typeof cursor !== 'bigint') throw new RequestError('Страница обсуждения недоступна.');
      parameters.push(cursor);
    }
    parameters.push(WORKFLOW_COMMENT_PAGE_SIZE + 1);
    const rows = this.db.prepare(`SELECT ${COMMENT_COLUMNS} FROM workflow_comments WHERE run_id = ?
      ${before === undefined ? '' : 'AND sequence < ?'} ORDER BY sequence DESC LIMIT ?`).all(...parameters) as unknown as WorkflowComment[];
    const comments = rows.slice(0, WORKFLOW_COMMENT_PAGE_SIZE).reverse().map(row => ({ ...row }));
    return { kind: 'workflow_comments', comments, ...(rows.length > comments.length ? { olderCursor: comments[0].id } : {}) };
  }

  post(runId: string, requestId: string, body: string): WorkflowCommentResult {
    if (!isWorkflowCommentBody(body)) throw new RequestError('Введите комментарий допустимой длины.');
    return this.transaction(() => {
      const existing = this.db.prepare(`SELECT ${COMMENT_COLUMNS} FROM workflow_comments WHERE run_id = ? AND request_id = ?`)
        .get(runId, requestId) as WorkflowComment | undefined;
      if (existing) {
        if (existing.body !== body) throw new RequestError('Конфликт requestId комментария.');
        return { kind: 'workflow_comment', comment: { ...existing } };
      }
      this.requireRun(runId);
      const full = this.db.prepare('SELECT 1 FROM workflow_comments WHERE run_id = ? LIMIT 1 OFFSET ?')
        .get(runId, MAX_WORKFLOW_COMMENTS - 1);
      if (full) throw new RequestError('В обсуждении достигнут лимит комментариев.');
      const comment = { id: randomUUID(), runId, body, createdAt: new Date().toISOString() };
      this.db.prepare('INSERT INTO workflow_comments (id, run_id, request_id, body, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(comment.id, runId, requestId, body, comment.createdAt);
      return { kind: 'workflow_comment', comment };
    });
  }

  private requireRun(runId: string): void {
    if (!this.db.prepare('SELECT 1 FROM workflow_runs WHERE id = ?').get(runId)) throw new RequestError('Запуск схемы не найден.');
  }
}
