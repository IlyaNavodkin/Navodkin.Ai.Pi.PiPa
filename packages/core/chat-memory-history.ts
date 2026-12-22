import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isRewindId } from '../contracts/chat-rewind';
import { RequestError } from './request-error';

// A completed fork has its own transcript and turns. Rewinding, in contrast, leaves
// the original session and each new prefix owned by the same conversation.
export function sessionIds(db: DatabaseSync, id: string): string[] {
  const rows = db.prepare(`SELECT id FROM chat_rewinds WHERE conversation_id=? ORDER BY rowid`).all(id);
  return [id, ...rows.map(row => String(row.id))];
}

export function historyBlock(db: DatabaseSync, id: string): string | undefined {
  const chat = db.prepare(`SELECT managed_workflow_run_id, runtime_fence, config_state FROM conversations WHERE id=?`).get(id);
  if (!chat) return 'Чат не найден.';
  if (chat.managed_workflow_run_id) return 'История нужна для запуска схемы.';
  if (chat.runtime_fence || chat.config_state === 'applying' || chat.config_state === 'recovering')
    return 'Дождитесь завершения настройки или восстановления Pi.';
  if (db.prepare(`SELECT 1 FROM turns WHERE conversation_id=? AND (status IN ('queued','running','cancelling') OR
    (status='interrupted' AND NOT EXISTS(SELECT 1 FROM chat_interruption_resolutions r WHERE r.turn_id=turns.id))) LIMIT 1`).get(id))
    return 'В чате есть активный, ожидающий или неподтверждённый ход.';
  if (db.prepare(`SELECT 1 FROM subagent_runs WHERE parent_conversation_id=? OR child_conversation_id=? LIMIT 1`).get(id,id))
    return 'История связана с запуском субагента.';
  if (db.prepare(`SELECT 1 FROM conversation_forks WHERE source_id=? AND status IN ('pending','dispatched') LIMIT 1`).get(id))
    return 'Идёт создание ветки чата.';
  if (db.prepare(`SELECT 1 FROM chat_rewinds WHERE conversation_id=? AND status IN ('prepared','moving','recovery') LIMIT 1`).get(id))
    return 'Сначала завершите возврат к реплике или восстановление файлов.';
  if (db.prepare(`SELECT 1 FROM human_question_continuations c JOIN human_questions q ON q.id=c.question_id
      WHERE c.conversation_id=? OR q.conversation_id=? LIMIT 1`).get(id,id))
    return 'Ответ на вопрос связан с другим чатом.';
  if (db.prepare(`SELECT 1 FROM human_questions WHERE conversation_id=? AND status IN ('pending','delivering')
      UNION ALL SELECT 1 FROM mcp_invocations WHERE conversation_id=? AND
        (status IN ('reserved','dispatched') OR (status='unknown' AND review_request_id IS NULL))
      UNION ALL SELECT 1 FROM browser_actions b JOIN turns t ON t.id=b.turn_id
        WHERE t.conversation_id=? AND b.state IN ('pending','dispatched') LIMIT 1`).get(id,id,id))
    return 'Проверьте незавершённые вопросы и действия инструментов.';
  // Session directories are addressed solely by UUID, including on case-insensitive Windows volumes.
  if (!isRewindId(id) || db.prepare(`WITH owned AS (
        SELECT ? AS dir UNION ALL SELECT id FROM chat_rewinds WHERE conversation_id=?
      ) SELECT 1 FROM owned o JOIN conversations c ON c.id=o.dir COLLATE NOCASE WHERE c.id<>?
      UNION ALL SELECT 1 FROM owned o JOIN chat_rewinds r ON r.id=o.dir COLLATE NOCASE
        WHERE r.conversation_id<>? LIMIT 1`).get(id,id,id,id))
    return 'Не удалось подтвердить принадлежность сессии Pi.';
}

/** Call inside the same transaction that checks the confirmed plan, after retiring Pi. */
export function clearHistory(db: DatabaseSync, id: string): void {
  if (!db.isTransaction) throw new RequestError('Для очистки истории нужна транзакция.');
  const reason = historyBlock(db,id);
  if (reason) throw new RequestError(reason);

  // Store uses max(events.seq) as its global cursor. Pin a fresh high-water mark
  // before deleting the tail. Preserve only request hashes to reject delayed retries.
  const marker = db.prepare(`INSERT INTO events(conversation_id,type,data)
    VALUES (?,'conversation.history_cleared','{}')`).run(id).lastInsertRowid;
  const remember = db.prepare(`INSERT INTO events(conversation_id,type,data) VALUES (?,'conversation.request_cleared',?)`);
  for (const row of db.prepare('SELECT request_id FROM commands WHERE conversation_id=?').iterate(id)) {
    remember.run(id,createHash('sha256').update(String(row.request_id)).digest('hex'));
  }

  const turns = 'SELECT id FROM turns WHERE conversation_id=?';
  db.prepare(`DELETE FROM chat_archived_mode_events WHERE seq IN (SELECT seq FROM events WHERE conversation_id=?)`).run(id);
  for (const table of ['chat_feed','chat_turn_boundaries','chat_archived_turns','browser_actions','browser_captures',
    'human_questions','mcp_invocations','commands','chat_rewinds','events']) {
    db.prepare(`DELETE FROM ${table} WHERE turn_id IN (${turns})`).run(id);
  }
  db.prepare(`DELETE FROM events WHERE conversation_id=? AND seq<?
    AND type NOT IN ('conversation.request_cleared','conversation.memory_staging','conversation.memory_committed')`).run(id,marker);
  // chat_images is ON DELETE CASCADE. Keep project usage accounting, user settings,
  // title, shelf placement, and branch provenance independent of transcript lifetime.
  db.prepare('DELETE FROM turns WHERE conversation_id=?').run(id);
  db.prepare('UPDATE conversations SET applied_config=NULL, config_state=NULL WHERE id=?').run(id);
}
