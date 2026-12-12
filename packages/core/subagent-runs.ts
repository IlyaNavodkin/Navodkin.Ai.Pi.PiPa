import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { TurnEvent } from '../contracts';
import { isSubagentInvocation, MAX_ACTIVE_SUBAGENT_TURNS, MAX_SUBAGENT_TOOL_CALL_ID_LENGTH, SUBAGENT_CAPABILITY,
  type SubagentInvocation, type SubagentRun, type SubagentScope } from '../contracts/subagent';

export const SUBAGENT_SCHEMA_VERSION = 23;

export type SubagentStart =
  | { kind: 'created'; run: SubagentRun; event: TurnEvent }
  | { kind: 'replayed'; run: SubagentRun }
  | { kind: 'rejected'; reason: 'invalid' | 'inactive' | 'conflict' | 'capacity' };

type RunRow = SubagentRun & { toolCallId: string; taskHash: string };
type QueuedChild = { conversationId: string; turnId: string };

const runColumns = `r.id, r.project_id AS projectId, r.parent_conversation_id AS parentConversationId,
  r.parent_turn_id AS parentTurnId, r.child_conversation_id AS childConversationId, r.child_turn_id AS childTurnId,
  t.status, r.created_at AS createdAt, r.provider_tool_call_id AS toolCallId, r.task_hash AS taskHash`;
const ownRun = 'subagent_runs r JOIN turns t ON t.id = r.child_turn_id';

export function migrateSubagentRuns(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE subagent_runs (
      id TEXT PRIMARY KEY NOT NULL,
      project_id TEXT NOT NULL REFERENCES projects(id),
      parent_conversation_id TEXT NOT NULL REFERENCES conversations(id),
      parent_turn_id TEXT NOT NULL UNIQUE REFERENCES turns(id),
      provider_tool_call_id TEXT NOT NULL CHECK (length(provider_tool_call_id) BETWEEN 1 AND ${MAX_SUBAGENT_TOOL_CALL_ID_LENGTH}),
      task_hash TEXT NOT NULL CHECK (length(task_hash) = 64),
      child_conversation_id TEXT NOT NULL UNIQUE REFERENCES conversations(id),
      child_turn_id TEXT NOT NULL UNIQUE REFERENCES turns(id),
      created_at TEXT NOT NULL,
      CHECK (parent_conversation_id <> child_conversation_id AND parent_turn_id <> child_turn_id)
    );
    CREATE INDEX subagent_parent_conversation ON subagent_runs(parent_conversation_id);
    CREATE INDEX subagent_active_child_turns ON turns(status, id) WHERE status IN ('queued','running','cancelling');
    CREATE INDEX subagent_fenced_conversations ON conversations(id) WHERE runtime_fence IS NOT NULL;
    PRAGMA user_version = ${SUBAGENT_SCHEMA_VERSION};
  `);
}

function publicRun(row: RunRow): SubagentRun {
  const { toolCallId: _call, taskHash: _hash, ...run } = row;
  return run;
}

export class SubagentRuns {
  constructor(private readonly db: DatabaseSync, private readonly transaction: <T>(operation: () => T) => T) {}

  /** The caller supplies a synchronous child enqueue and publishes its event only after commit. */
  start(request: SubagentInvocation, createChild: (request: SubagentInvocation) => TurnEvent,link?:(run:SubagentRun)=>void,allowGeneric=false): SubagentStart {
    if (!isSubagentInvocation(request)) return { kind: 'rejected', reason: 'invalid' };
    const taskHash = createHash('sha256').update(JSON.stringify([request.task])).digest('hex');
    return this.transaction(() => {
      const prior = this.parentRow(request);
      if (prior) return prior.toolCallId === request.toolCallId && prior.taskHash === taskHash
        ? { kind: 'replayed', run: publicRun(prior) } : { kind: 'rejected', reason: 'conflict' };
      if (!this.eligibleParent(request,allowGeneric)) return { kind: 'rejected', reason: 'inactive' };
      if (this.capacityFull()) return { kind: 'rejected', reason: 'capacity' };

      const { projectId, parentConversationId, parentTurnId, toolCallId, task } = request;
      const event = createChild({ projectId, parentConversationId, parentTurnId, toolCallId, task });
      this.requireQueuedChild(request, event);
      const id = randomUUID();
      const createdAt = new Date().toISOString();
      const { conversationId: childConversationId, id: childTurnId } = event.turn;
      this.db.prepare(`INSERT INTO subagent_runs
        (id, project_id, parent_conversation_id, parent_turn_id, provider_tool_call_id, task_hash, child_conversation_id, child_turn_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, projectId, parentConversationId, parentTurnId,
        toolCallId, taskHash, childConversationId, childTurnId, createdAt);
      const run:SubagentRun={id,projectId,parentConversationId,parentTurnId,childConversationId,childTurnId,status:'queued',createdAt};
      link?.(run);
      return { kind:'created',run,event };
    });
  }

  get(scope: SubagentScope): SubagentRun | undefined {
    const row = this.parentRow(scope);
    if (row) return publicRun(row);
  }

  forChild(projectId: string, conversationId: string): SubagentRun | undefined {
    const row = this.db.prepare(`SELECT ${runColumns} FROM ${ownRun} WHERE r.project_id = ? AND r.child_conversation_id = ?`)
      .get(projectId, conversationId) as RunRow | undefined;
    if (row) return publicRun(row);
  }

  isManagedChild(conversationId: string): boolean {
    return this.db.prepare('SELECT 1 FROM subagent_runs WHERE child_conversation_id = ?').get(conversationId) !== undefined;
  }

  queuedForRecovery(): QueuedChild[] {
    const rows = this.db.prepare(`SELECT r.child_conversation_id AS conversationId, r.child_turn_id AS turnId FROM ${ownRun}
      WHERE t.status = 'queued' ORDER BY r.rowid`).all() as unknown as QueuedChild[];
    return rows.map(row => ({ ...row }));
  }

  private parentRow({ projectId, parentConversationId, parentTurnId }: SubagentScope): RunRow | undefined {
    return this.db.prepare(`SELECT ${runColumns} FROM ${ownRun}
      WHERE r.project_id = ? AND r.parent_conversation_id = ? AND r.parent_turn_id = ?`)
      .get(projectId, parentConversationId, parentTurnId) as RunRow | undefined;
  }

  private eligibleParent({ projectId, parentConversationId, parentTurnId }: SubagentScope,allowGeneric:boolean): boolean {
    return this.db.prepare(`SELECT 1 FROM turns t JOIN conversations c ON c.id = t.conversation_id
      LEFT JOIN agent_revisions a ON a.id = c.agent_revision_id
      WHERE c.project_id = ? AND c.id = ? AND t.id = ? AND t.status = 'running' AND t.dispatched = 1
        AND c.managed_workflow_run_id IS NULL AND c.runtime_fence IS NULL AND t.input_mode IS NULL AND t.operation IS NULL
        AND NOT EXISTS (SELECT 1 FROM subagent_runs WHERE child_conversation_id = c.id)
        AND ((? AND c.agent_revision_id IS NULL) OR (json_type(a.settings, '$.piTools') = 'array'
        AND EXISTS (SELECT 1 FROM json_each(a.settings, '$.piTools') WHERE type = 'text' AND value = ?)))`)
      .get(projectId,parentConversationId,parentTurnId,allowGeneric?1:0,SUBAGENT_CAPABILITY) !== undefined;
  }

  private capacityFull(): boolean {
    return this.db.prepare(`SELECT 1 FROM turns t JOIN subagent_runs r ON r.child_turn_id = t.id
      WHERE t.status IN ('queued','running','cancelling')
      UNION ALL
      SELECT 1 FROM conversations c JOIN subagent_runs r ON r.child_conversation_id = c.id JOIN turns t ON t.id = r.child_turn_id
      WHERE c.runtime_fence IS NOT NULL AND t.status NOT IN ('queued','running','cancelling') LIMIT 1 OFFSET ?`)
      .get(MAX_ACTIVE_SUBAGENT_TURNS - 1) !== undefined;
  }

  private requireQueuedChild({ projectId, parentConversationId, task }: SubagentInvocation, event: TurnEvent): void {
    const { conversationId, id, status, message } = event.turn;
    if (conversationId === parentConversationId || status !== 'queued' || message !== task ||
        (event.conversation && (event.conversation.id !== conversationId || event.conversation.projectId !== projectId)) ||
        !this.db.prepare(`SELECT 1 FROM turns t JOIN conversations c ON c.id = t.conversation_id
          WHERE c.project_id = ? AND c.id = ? AND t.id = ? AND t.status = 'queued' AND t.dispatched = 0 AND t.message = ?
            AND c.managed_workflow_run_id IS NULL AND c.runtime_fence IS NULL AND t.input_mode IS NULL AND t.operation IS NULL
            AND NOT EXISTS (SELECT 1 FROM turns other WHERE other.conversation_id = c.id AND other.id <> t.id)
            AND NOT EXISTS (SELECT 1 FROM subagent_runs WHERE child_conversation_id = c.id OR parent_conversation_id = c.id)`)
          .get(projectId, conversationId, id, task)) throw new Error('Invalid subagent child enqueue');
  }
}
