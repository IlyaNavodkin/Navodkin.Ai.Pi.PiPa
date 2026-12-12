import { createHmac, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isWorkflowExecutableCheck, isWorkflowExecutablePath } from '../contracts/workflow';
import type { WorkflowCheckExecution } from '../contracts/workflow-run';
import type { WorkflowCheckIdentity, WorkflowCheckOutcome } from './workflow-check-runner';
import { createProfileAuthority } from './profile-authority';
import { RequestError } from './request-error';

export type ApprovedWorkflowCheck = WorkflowCheckIdentity & { nodeId: string; label: string };
export interface WorkflowCheckApproval {
  id: string;
  projectId: string;
  revisionId: string;
  expiresAt: number;
  checks: ApprovedWorkflowCheck[];
}

export type WorkflowCheckReservation = { activationId: string; runId: string; nodeId: string; identity: WorkflowCheckIdentity };
export type WorkflowCheckState = Exclude<WorkflowCheckExecution['status'], 'running'> | 'dispatched';
export const CHECK_UNKNOWN_MESSAGE = 'Исход исполняемой проверки не подтверждён.';
export const WORKFLOW_CHECK_AUTHORITY_FILENAME = '.pipa-workflow-check-authority';
const MAX_OUTPUT_BYTES = 64 * 1024;
const sha256 = /^[a-f0-9]{64}$/;
const dosPath = /^[A-Za-z]:[\\/][^\0-\x1f]*$/;

type CheckRow = {
  status: WorkflowCheckState;
  exitCode: number | null;
  stdout: string | Uint8Array | null;
  stderr: string | Uint8Array | null;
  stdoutTruncated: number;
  stderrTruncated: number;
  reason: string | null;
};

type TerminalExecution = WorkflowCheckExecution & { status: 'pass' | 'fail' | 'block' | 'unknown' | 'cancelled' };
type GrantScope = { runId: string; projectId: string; revisionId: string; approvalId: string; nodeId: string };

function grantMac(key: Buffer, scope: GrantScope, identity: WorkflowCheckIdentity): Buffer {
  return createHmac('sha256', key).update(JSON.stringify([
    scope.runId, scope.projectId, scope.revisionId, scope.approvalId, scope.nodeId,
    identity.executable, identity.args, identity.cwd, identity.timeoutMs, identity.sha256,
  ])).digest();
}

function projectExecution({ status, exitCode, stdout, stderr, stdoutTruncated, stderrTruncated, reason }: CheckRow): WorkflowCheckExecution {
  const text = (value: string | Uint8Array) => typeof value === 'string' ? value : new TextDecoder().decode(value, { stream: true });
  return {
    status: status === 'dispatched' ? 'running' : status,
    ...(exitCode !== null ? { exitCode } : {}), ...(stdout !== null ? { stdout: text(stdout) } : {}),
    ...(stderr !== null ? { stderr: text(stderr) } : {}), ...(stdoutTruncated ? { stdoutTruncated: true } : {}),
    ...(stderrTruncated ? { stderrTruncated: true } : {}), ...(reason !== null ? { reason } : {}),
  };
}

export function migrateWorkflowChecks(db: DatabaseSync): void {
  db.exec(`
    ALTER TABLE workflow_runs ADD COLUMN check_approval_id TEXT;
    CREATE UNIQUE INDEX workflow_check_run_approval ON workflow_runs(check_approval_id) WHERE check_approval_id IS NOT NULL;
    CREATE TABLE workflow_check_authorizations (
      run_id TEXT NOT NULL REFERENCES workflow_runs(id),
      node_id TEXT NOT NULL,
      executable TEXT NOT NULL,
      args TEXT NOT NULL CHECK (json_valid(args)),
      cwd TEXT NOT NULL,
      timeout_ms INTEGER NOT NULL CHECK (timeout_ms BETWEEN 1 AND 120000),
      sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
      grant_mac TEXT NOT NULL CHECK (length(grant_mac) = 64),
      PRIMARY KEY (run_id, node_id)
    );
    CREATE TABLE workflow_check_executions (
      activation_id TEXT PRIMARY KEY NOT NULL REFERENCES workflow_activations(id),
      run_id TEXT NOT NULL REFERENCES workflow_runs(id),
      node_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('queued','dispatched','pass','fail','block','unknown','cancelled')),
      exit_code INTEGER CHECK (exit_code BETWEEN 0 AND 4294967295),
      stdout TEXT CHECK (length(CAST(stdout AS BLOB)) <= 65536),
      stderr TEXT CHECK (length(CAST(stderr AS BLOB)) <= 65536),
      stdout_truncated INTEGER NOT NULL DEFAULT 0 CHECK (stdout_truncated IN (0, 1)),
      stderr_truncated INTEGER NOT NULL DEFAULT 0 CHECK (stderr_truncated IN (0, 1)),
      reason TEXT,
      CHECK ((exit_code IS NOT NULL) = (status IN ('pass','fail'))),
      CHECK (status <> 'pass' OR exit_code = 0),
      CHECK (status <> 'fail' OR exit_code <> 0)
    );
    CREATE INDEX workflow_check_executions_run ON workflow_check_executions(run_id);
    CREATE UNIQUE INDEX workflow_single_open_check ON workflow_check_executions(run_id) WHERE status IN ('queued','dispatched');
    DROP INDEX workflow_single_agent;
    CREATE UNIQUE INDEX workflow_single_agent ON workflow_activations ((1)) WHERE kind = 'agent' AND status = 'running' AND parked = 0;
    PRAGMA user_version = 17;
  `);
}

export function isWorkflowCheckIdentity(value: unknown): value is WorkflowCheckIdentity {
  return isWorkflowExecutableCheck(value) && isWorkflowExecutablePath(value.executable) &&
    'cwd' in value && typeof value.cwd === 'string' && value.cwd.length <= 2048 && dosPath.test(value.cwd) &&
    'sha256' in value && typeof value.sha256 === 'string' && sha256.test(value.sha256);
}

function boundedOutput(output: string | undefined, truncated: boolean | undefined): { text?: string; truncated: boolean } {
  if (typeof output !== 'string') return { truncated: truncated === true };
  const bytes = Buffer.from(output);
  if (bytes.length <= MAX_OUTPUT_BYTES) return { text: output, truncated: truncated === true };
  return { text: new TextDecoder().decode(bytes.subarray(0, MAX_OUTPUT_BYTES), { stream: true }), truncated: true };
}

function reasonCode(reason: unknown, fallback: string): string {
  return typeof reason === 'string' && /^[a-z0-9_-]{1,64}$/.test(reason) ? reason : fallback;
}

export function checkOutcome(outcome: WorkflowCheckOutcome): TerminalExecution {
  const stdout = boundedOutput(outcome.stdout, outcome.stdoutTruncated);
  const stderr = boundedOutput(outcome.stderr, outcome.stderrTruncated);
  const output = {
    ...(stdout.text === undefined ? {} : { stdout: stdout.text }),
    ...(stderr.text === undefined ? {} : { stderr: stderr.text }),
    ...(stdout.truncated ? { stdoutTruncated: true } : {}),
    ...(stderr.truncated ? { stderrTruncated: true } : {}),
  };
  if (outcome.kind === 'exited' && Number.isSafeInteger(outcome.exitCode) && outcome.exitCode >= 0 && outcome.exitCode <= 0xffffffff) {
    return { status: outcome.exitCode === 0 ? 'pass' : 'fail', exitCode: outcome.exitCode, ...output };
  }
  if (outcome.kind === 'blocked') return { status: 'block', reason: reasonCode(outcome.reason, 'runner-blocked'), ...output };
  return { status: 'unknown', reason: reasonCode('reason' in outcome ? outcome.reason : undefined, 'runner-unconfirmed'), ...output };
}

export class WorkflowChecks {
  private readonly authorityKey: ReturnType<typeof createProfileAuthority>;

  constructor(private readonly db: DatabaseSync, keyPath?: string) {
    this.authorityKey = createProfileAuthority(keyPath);
  }

  authorize(runId: string, approval: WorkflowCheckApproval): void {
    let key: Buffer | undefined;
    try { key = this.authorityKey(true); }
    catch { throw new RequestError('Не удалось сохранить подтверждение исполняемых проверок в этом профиле.'); }
    if (!key) throw new RequestError('Не удалось сохранить подтверждение исполняемых проверок в этом профиле.');
    const { id: approvalId, projectId, revisionId } = approval;
    const insert = this.db.prepare(`INSERT INTO workflow_check_authorizations
      (run_id, node_id, executable, args, cwd, timeout_ms, sha256, grant_mac) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const identity of approval.checks) {
      const { nodeId, executable, args, cwd, timeoutMs, sha256 } = identity;
      const mac = grantMac(key, { runId, projectId, revisionId, approvalId, nodeId }, identity);
      insert.run(runId, nodeId, executable, JSON.stringify(args), cwd, timeoutMs, sha256, mac.toString('hex'));
    }
  }

  reserve(activationId: string, runId: string, nodeId: string): void {
    this.db.prepare("INSERT INTO workflow_check_executions (activation_id, run_id, node_id, status) VALUES (?, ?, ?, 'queued')")
      .run(activationId, runId, nodeId);
  }

  status(activationId: string): WorkflowCheckState | undefined {
    return this.db.prepare('SELECT status FROM workflow_check_executions WHERE activation_id = ?')
      .get(activationId)?.status as WorkflowCheckState | undefined;
  }

  reservation(activationId: string): WorkflowCheckReservation | undefined {
    const row = this.db.prepare(`SELECT e.run_id AS runId, e.node_id AS nodeId,
      r.project_id AS projectId, r.revision_id AS revisionId, r.check_approval_id AS approvalId,
      a.executable, a.args, a.cwd, a.timeout_ms AS timeoutMs, a.sha256, a.grant_mac AS mac
      FROM workflow_check_executions e JOIN workflow_check_authorizations a ON a.run_id = e.run_id AND a.node_id = e.node_id
      JOIN workflow_runs r ON r.id = e.run_id
      WHERE e.activation_id = ? AND e.status = 'queued' AND r.check_approval_id IS NOT NULL`).get(activationId);
    if (!row || typeof row.args !== 'string' || typeof row.mac !== 'string' || !sha256.test(row.mac)) return;
    const scope = {
      runId: String(row.runId), projectId: String(row.projectId), revisionId: String(row.revisionId),
      approvalId: String(row.approvalId), nodeId: String(row.nodeId),
    };
    try {
      const identity = { executable: row.executable, args: JSON.parse(row.args) as unknown, cwd: row.cwd, timeoutMs: row.timeoutMs, sha256: row.sha256 };
      if (!isWorkflowCheckIdentity(identity)) return;
      const key = this.authorityKey(false);
      if (!key || !timingSafeEqual(grantMac(key, scope, identity), Buffer.from(row.mac, 'hex'))) return;
      return { activationId, runId: scope.runId, nodeId: scope.nodeId, identity };
    } catch { return; }
  }

  dispatch(reservation: WorkflowCheckReservation): boolean {
    const { activationId, runId, nodeId, identity } = reservation;
    const current = this.reservation(activationId);
    if (!current || current.runId !== runId || current.nodeId !== nodeId || JSON.stringify(current.identity) !== JSON.stringify(identity)) return false;
    return this.db.prepare(`UPDATE workflow_check_executions SET status = 'dispatched'
      WHERE activation_id = ? AND status = 'queued' AND EXISTS (
        SELECT 1 FROM workflow_activations n JOIN workflow_runs r ON r.id = n.run_id
        WHERE n.id = workflow_check_executions.activation_id AND n.status = 'running' AND n.superseded_by_rework_id IS NULL
          AND r.node_id = n.node_id AND r.status IN ('queued','running') AND r.desired_state = 'running'
      )`).run(activationId).changes === 1;
  }

  finish(activationId: string, expected: 'queued' | 'dispatched', outcome: TerminalExecution): boolean {
    return this.db.prepare(`UPDATE workflow_check_executions SET status = ?, exit_code = ?, stdout = ?, stderr = ?,
      stdout_truncated = ?, stderr_truncated = ?, reason = ? WHERE activation_id = ? AND status = ?`)
      .run(outcome.status, outcome.exitCode ?? null, outcome.stdout ?? null, outcome.stderr ?? null,
        outcome.stdoutTruncated ? 1 : 0, outcome.stderrTruncated ? 1 : 0, outcome.reason ?? null, activationId, expected).changes === 1;
  }

  forRun(runId: string): Map<string, WorkflowCheckExecution> {
    const rows = this.db.prepare(`SELECT activation_id AS activationId, status, exit_code AS exitCode,
      substr(CAST(stdout AS BLOB), 1, 2048) AS stdout, substr(CAST(stderr AS BLOB), 1, 2048) AS stderr,
      (stdout_truncated = 1 OR length(CAST(stdout AS BLOB)) > 2048) AS stdoutTruncated,
      (stderr_truncated = 1 OR length(CAST(stderr AS BLOB)) > 2048) AS stderrTruncated, reason
      FROM workflow_check_executions WHERE run_id = ?`).all(runId) as unknown as (CheckRow & { activationId: string })[];
    return new Map(rows.map(row => [row.activationId, projectExecution(row)]));
  }

  output(runId: string, activationId: string): WorkflowCheckExecution | undefined {
    const row = this.db.prepare(`SELECT execution.status, execution.exit_code AS exitCode,
      CAST(execution.stdout AS BLOB) AS stdout, CAST(execution.stderr AS BLOB) AS stderr,
      execution.stdout_truncated AS stdoutTruncated, execution.stderr_truncated AS stderrTruncated, execution.reason
      FROM workflow_check_executions execution
      JOIN workflow_activations activation ON activation.id = execution.activation_id AND activation.run_id = execution.run_id
      WHERE execution.run_id = ? AND execution.activation_id = ?`).get(runId, activationId) as CheckRow | undefined;
    return row && projectExecution(row);
  }

  recover(): void {
    this.db.prepare(`UPDATE workflow_activations SET status = 'interrupted', error = ?
      WHERE id IN (SELECT activation_id FROM workflow_check_executions WHERE status = 'dispatched')`).run(CHECK_UNKNOWN_MESSAGE);
    this.db.prepare(`UPDATE workflow_runs SET status = 'interrupted', node_id = NULL, error = ?, updated_at = ?
      WHERE id IN (SELECT run_id FROM workflow_check_executions WHERE status = 'dispatched')`)
      .run(CHECK_UNKNOWN_MESSAGE, new Date().toISOString());
    this.db.exec("UPDATE workflow_check_executions SET status = 'unknown', reason = 'recovered-unknown' WHERE status = 'dispatched'");
  }
}
