import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { MAX_PROJECT_PREVIEW_BYTES } from '../contracts/files';
import { isProjectRevertRequest, isRevertPath } from '../contracts/project-revert';
import type { RecoveryInbox, RecoveryItem } from '../contracts/recovery-inbox';
import { checkProjectPath, readProjectBytes } from './project-files';
import { revertOriginalSegments, type ProjectReverts } from './project-revert';

const MAX_ITEMS_PER_KIND = 20;
const MAX_REVERT_SCAN = 2 * MAX_ITEMS_PER_KIND;

type RevertItem = Extract<RecoveryItem, { kind: 'project_revert' }>;
type RevertRow = Omit<RevertItem, 'kind' | 'status' | 'targetMissing' | 'recoveryPath'> & {
  requestId: string;
  root: string;
  beforeHash: string;
  recoveryPath: string | null;
};
type WorkflowRow = { projectId: string; runId: string; revisionId: string; conversationId: string | null };
type WorkflowCheckRow = Pick<Extract<RecoveryItem, { kind: 'workflow_check' }>, 'projectId' | 'runId' | 'activationId'>;
type McpRow = Omit<Extract<RecoveryItem, { kind: 'mcp_invocation' }>, 'kind' | 'status'>;
type ChatRow = { projectId: string; conversationId: string };

export class RecoveryInboxReader {
  constructor(private readonly db: DatabaseSync, private readonly reverts: Pick<ProjectReverts, 'isRecoveryBusy'>) {}

  async list(projectId: string | undefined, isChatBusy: (conversationId: string) => boolean): Promise<RecoveryInbox> {
    const revert = await this.listReverts(projectId);
    const parameters = projectId === undefined ? [] : [projectId];
    const checks = this.db.prepare(`SELECT r.project_id AS projectId, r.id AS runId, c.activation_id AS activationId
      FROM workflow_check_executions c JOIN workflow_runs r ON r.id = c.run_id
      WHERE c.status = 'unknown' ${projectId === undefined ? '' : 'AND r.project_id = ?'}
      ORDER BY c.rowid DESC LIMIT ?`).all(...parameters, MAX_ITEMS_PER_KIND + 1) as unknown as WorkflowCheckRow[];
    const mcp = this.db.prepare(`SELECT c.project_id AS projectId, i.conversation_id AS conversationId, i.turn_id AS turnId,
      i.id AS invocationId, coalesce(json_extract(g.descriptor, '$.name'), g.id) AS toolName
      FROM mcp_invocations i JOIN conversations c ON c.id = i.conversation_id JOIN mcp_grants g ON g.id = i.tool_id
      WHERE i.status = 'unknown' AND i.review_request_id IS NULL ${projectId === undefined ? '' : 'AND c.project_id = ?'}
      ORDER BY i.rowid DESC LIMIT ?`).all(...parameters, MAX_ITEMS_PER_KIND + 1) as unknown as McpRow[];
    const workflows = this.db.prepare(`SELECT r.project_id AS projectId, r.id AS runId, r.revision_id AS revisionId,
      (SELECT t.conversation_id FROM workflow_activations n JOIN workflow_attempts a ON a.activation_id = n.id
        JOIN turns t ON t.id = a.turn_id WHERE n.run_id = r.id AND n.status = 'interrupted'
        ORDER BY n.rowid DESC, a.number DESC LIMIT 1) AS conversationId
      FROM workflow_runs r WHERE r.status = 'interrupted' ${projectId === undefined ? '' : 'AND r.project_id = ?'}
      AND NOT EXISTS (SELECT 1 FROM workflow_check_executions c WHERE c.run_id = r.id AND c.status = 'unknown')
      ORDER BY r.rowid DESC LIMIT ?`).all(...parameters, MAX_ITEMS_PER_KIND + 1) as unknown as WorkflowRow[];
    const chats = this.db.prepare(`SELECT project_id AS projectId, id AS conversationId FROM conversations
      WHERE runtime_fence = 'blocked' AND managed_workflow_run_id IS NULL ${projectId === undefined ? '' : 'AND project_id = ?'}
      ORDER BY rowid DESC LIMIT ?`).all(...parameters, MAX_ITEMS_PER_KIND + 1) as unknown as ChatRow[];
    const items: RecoveryItem[] = [
      ...revert.items,
      ...checks.slice(0, MAX_ITEMS_PER_KIND).map(row => ({ kind: 'workflow_check' as const, status: 'unknown' as const, ...row })),
      ...mcp.slice(0, MAX_ITEMS_PER_KIND).map(row => ({ kind: 'mcp_invocation' as const, status: 'unknown' as const, ...row })),
      ...workflows.filter(row => !row.conversationId || !isChatBusy(row.conversationId)).slice(0, MAX_ITEMS_PER_KIND)
        .map(({ conversationId, ...row }) => ({ kind: 'workflow_run' as const, status: 'interrupted' as const,
          ...row, ...(conversationId ? { conversationId } : {}) })),
      ...chats.filter(row => !isChatBusy(row.conversationId)).slice(0, MAX_ITEMS_PER_KIND)
        .map(row => ({ kind: 'chat_runtime' as const, status: 'blocked' as const, ...row })),
    ];
    return { kind: 'recovery_inbox', items, truncated: revert.truncated || checks.length > MAX_ITEMS_PER_KIND || mcp.length > MAX_ITEMS_PER_KIND ||
      workflows.length > MAX_ITEMS_PER_KIND || chats.length > MAX_ITEMS_PER_KIND };
  }

  private async listReverts(projectId?: string): Promise<{ items: RevertItem[]; truncated: boolean }> {
    const rows = this.db.prepare(`SELECT f.project_id AS projectId, f.preview_id AS previewId, f.request_id AS requestId,
      f.path, f.before_hash AS beforeHash, f.recovery_path AS recoveryPath, p.root
      FROM project_file_reverts f JOIN projects p ON p.id = f.project_id
      WHERE f.status IN ('moving','unknown') ${projectId === undefined ? '' : 'AND f.project_id = ?'}
      ORDER BY f.rowid DESC LIMIT ?`).all(...(projectId === undefined ? [] : [projectId]), MAX_REVERT_SCAN + 1) as unknown as RevertRow[];
    const items: RevertItem[] = [];
    const current = this.db.prepare('SELECT status, recovery_path AS recoveryPath FROM project_file_reverts WHERE project_id = ? AND request_id = ?');
    for (const row of rows.slice(0, MAX_REVERT_SCAN)) {
      const { projectId: id, previewId, requestId, path } = row;
      const segments = path.split('/');
      if (this.reverts.isRecoveryBusy(id, path) || !isRevertPath(segments) ||
          !isProjectRevertRequest({ type: 'project.revert.apply', projectId: id, previewId, requestId })) continue;
      if (items.length === MAX_ITEMS_PER_KIND) return { items, truncated: true };

      const copySegments = revertOriginalSegments(segments, previewId);
      const copyPath = copySegments.join('/');
      const [target, copy] = await Promise.all([
        checkProjectPath(row.root, segments),
        row.recoveryPath === null || row.recoveryPath === copyPath
          ? readProjectBytes(row.root, copySegments, MAX_PROJECT_PREVIEW_BYTES) : undefined,
      ]);
      if (this.reverts.isRecoveryBusy(id, path)) continue;
      const journal = current.get(id, requestId);
      const status = journal?.status;
      if (status !== 'moving' && status !== 'unknown') continue;
      const verifiedCopy = (journal?.recoveryPath === null || journal?.recoveryPath === copyPath) &&
        copy?.status === 'ok' && createHash('sha256').update(copy.bytes).digest('hex') === row.beforeHash;
      items.push({ kind: 'project_revert', projectId: id, previewId, status, path,
        ...(target.status === 'not_found' ? { targetMissing: true as const } : {}), ...(verifiedCopy ? { recoveryPath: copyPath } : {}) });
    }
    return { items, truncated: rows.length > MAX_REVERT_SCAN };
  }
}
