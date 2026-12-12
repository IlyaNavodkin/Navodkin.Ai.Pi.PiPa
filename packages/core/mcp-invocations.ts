import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { RequestError } from './request-error';

type InvocationScope = { conversationId: string; turnId: string; toolId: string; toolCallId: string };
type TerminalInvocation = 'rejected' | 'returned' | 'unknown';

export function migrateMcpInvocations(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE mcp_invocations (
      id TEXT PRIMARY KEY NOT NULL,
      conversation_id TEXT NOT NULL REFERENCES conversations(id),
      turn_id TEXT NOT NULL REFERENCES turns(id),
      tool_id TEXT NOT NULL REFERENCES mcp_grants(id),
      tool_call_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('reserved', 'dispatched', 'rejected', 'returned', 'unknown')),
      review_request_id TEXT CHECK (review_request_id IS NULL OR status = 'unknown'),
      UNIQUE (turn_id, tool_call_id)
    );
    CREATE UNIQUE INDEX mcp_active_invocation ON mcp_invocations (conversation_id, tool_id)
      WHERE status IN ('reserved', 'dispatched') OR (status = 'unknown' AND review_request_id IS NULL);
  `);
}

export class McpInvocationJournal {
  constructor(private readonly db: DatabaseSync) {}

  reserve({ conversationId, turnId, toolId, toolCallId }: InvocationScope): string | undefined {
    const id = randomUUID();
    // The HTTP transport connects localhost to 127.0.0.1 while preserving the original Host header.
    const result = this.db.prepare(`INSERT INTO mcp_invocations (id, conversation_id, turn_id, tool_id, tool_call_id, status)
      SELECT ?, t.conversation_id, t.id, selected.id, ?, 'reserved' FROM turns t
      JOIN mcp_grants selected ON selected.id = ? WHERE t.id = ? AND t.conversation_id = ?
      AND NOT EXISTS (
        SELECT 1 FROM mcp_invocations previous JOIN mcp_grants earlier ON earlier.id = previous.tool_id
        WHERE (previous.status IN ('reserved', 'dispatched') OR (previous.status = 'unknown' AND previous.review_request_id IS NULL))
          AND earlier.endpoint IN (selected.endpoint, CASE
            WHEN selected.endpoint GLOB 'http://localhost[:/]*'
              THEN 'http://127.0.0.1' || substr(selected.endpoint, length('http://localhost') + 1)
            WHEN selected.endpoint GLOB 'http://127.0.0.1[:/]*'
              THEN 'http://localhost' || substr(selected.endpoint, length('http://127.0.0.1') + 1)
          END)
          AND json_extract(earlier.descriptor, '$.name') = json_extract(selected.descriptor, '$.name')
          AND json_type(earlier.descriptor, '$.annotations.readOnlyHint') = 'false'
      ) ON CONFLICT DO NOTHING`).run(id, toolCallId, toolId, turnId, conversationId);
    if (result.changes === 1) return id;
  }

  dispatch(id: string): boolean {
    return this.db.prepare("UPDATE mcp_invocations SET status = 'dispatched' WHERE id = ? AND status = 'reserved'")
      .run(id).changes === 1;
  }

  finish(id: string, outcome: TerminalInvocation): TerminalInvocation | undefined {
    const row = this.db.prepare(`UPDATE mcp_invocations
      SET status = CASE WHEN status = 'reserved' THEN 'rejected' WHEN ? = 'returned' THEN 'returned' ELSE 'unknown' END
      WHERE id = ? AND status IN ('reserved', 'dispatched') RETURNING status`).get(outcome, id);
    return row?.status as TerminalInvocation | undefined;
  }

  hasUnconfirmedDispatch(turnId: string): boolean {
    return this.db.prepare("SELECT 1 FROM mcp_invocations WHERE turn_id = ? AND status IN ('dispatched','unknown') LIMIT 1")
      .get(turnId) !== undefined;
  }

  recover(): void {
    this.db.exec(`UPDATE mcp_invocations SET status = CASE WHEN status = 'dispatched' THEN 'unknown' ELSE 'rejected' END
      WHERE status IN ('reserved', 'dispatched')`);
  }

  review(conversationId: string, invocationId: string, requestId: string): void {
    const updated = this.db.prepare(`UPDATE mcp_invocations SET review_request_id = ?
      WHERE id = ? AND conversation_id = ? AND status = 'unknown' AND (review_request_id IS NULL OR review_request_id = ?)`)
      .run(requestId, invocationId, conversationId, requestId);
    if (updated.changes !== 1) throw new RequestError('Операция MCP уже сверена или не найдена в этом чате.');
  }
}
