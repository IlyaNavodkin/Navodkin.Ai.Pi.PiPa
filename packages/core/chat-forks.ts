import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Conversation, ConversationForkResult } from '../contracts';
import { RequestError } from './request-error';

type ForkStatus = 'pending' | 'dispatched' | 'succeeded' | 'failed' | 'unknown';
export type ForkIntent = { sourceId: string; requestId: string; targetId: string; status: ForkStatus; error: string | null };
const UNKNOWN_FORK = 'Ветвление Pi не подтверждено. Исходный чат остаётся доступен.';

export function migrateChatForks(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE conversation_forks (
      source_id TEXT NOT NULL REFERENCES conversations(id),
      request_id TEXT NOT NULL,
      target_id TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL CHECK (status IN ('pending','dispatched','succeeded','failed','unknown')),
      error TEXT,
      PRIMARY KEY (source_id, request_id)
    );
    PRAGMA user_version = 12;
  `);
}

export class ChatForks {
  constructor(
    private readonly db: DatabaseSync,
    private readonly transaction: <T>(operation: () => T) => T,
    private readonly getChat: (id: string) => Conversation,
    private readonly copyChat: (source: string, target: string) => Conversation,
  ) {}

  begin(sourceId: string, requestId: string, available: boolean): ForkIntent {
    return this.transaction(() => {
      const previous = this.db.prepare(`SELECT source_id AS sourceId, request_id AS requestId, target_id AS targetId, status, error
        FROM conversation_forks WHERE source_id = ? AND request_id = ?`).get(sourceId, requestId) as ForkIntent | undefined;
      if (previous) return previous;
      if (!available) throw new RequestError('Откройте свободный чат с подтверждённым завершением хода.');
      if (!this.db.prepare(`SELECT 1 FROM turns WHERE conversation_id = ? AND status = 'succeeded' AND input_mode IS NULL AND operation IS NULL LIMIT 1`).get(sourceId)) {
        throw new RequestError('Ветвление доступно после первого завершённого ответа.');
      }
      const targetId = randomUUID();
      this.db.prepare(`INSERT INTO conversation_forks (source_id, request_id, target_id, status) VALUES (?, ?, ?, 'pending')`)
        .run(sourceId, requestId, targetId);
      return { sourceId, requestId, targetId, status: 'pending', error: null };
    });
  }

  result(intent: ForkIntent): ConversationForkResult {
    if (intent.status === 'succeeded') return { status: 'succeeded', conversation: this.getChat(intent.targetId) };
    if (intent.status === 'failed') return { status: 'failed', error: intent.error ?? 'Pi не создал ветку чата.' };
    return { status: 'unknown', error: intent.error ?? UNKNOWN_FORK };
  }

  dispatch(intent: ForkIntent): void {
    const updated = this.db.prepare(`UPDATE conversation_forks SET status = 'dispatched' WHERE target_id = ? AND status = 'pending'`)
      .run(intent.targetId);
    if (updated.changes !== 1) throw new Error('Fork is not ready to dispatch');
  }

  finish(intent: ForkIntent): Conversation {
    return this.transaction(() => {
      const updated = this.db.prepare(`UPDATE conversation_forks SET status = 'succeeded' WHERE target_id = ? AND status = 'dispatched'`)
        .run(intent.targetId);
      if (updated.changes !== 1) throw new Error('Fork dispatch has not been recorded');
      return this.copyChat(intent.sourceId, intent.targetId);
    });
  }

  fail(intent: ForkIntent, failure?: string): ConversationForkResult {
    const status = failure ? 'failed' : 'unknown';
    const error = failure ?? UNKNOWN_FORK;
    this.db.prepare(`UPDATE conversation_forks SET status = ?, error = ? WHERE target_id = ? AND status IN ('pending','dispatched')`)
      .run(status, error, intent.targetId);
    return { status, error };
  }

  recover(): void {
    this.db.prepare(`UPDATE conversation_forks SET status = 'failed', error = 'Ветвление было остановлено до запуска Pi.' WHERE status = 'pending'`).run();
    this.db.prepare(`UPDATE conversation_forks SET status = 'unknown', error = ? WHERE status = 'dispatched'`).run(UNKNOWN_FORK);
  }
}
