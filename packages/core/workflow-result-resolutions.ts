import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ResultFormat } from '../contracts/workflow';
import { RequestError } from './request-error';
import { MAX_WORKFLOW_RESULT_LENGTH } from './workflow-result';

export const WORKFLOW_RESULT_RESOLUTION_SCHEMA_VERSION = 22;

export interface WorkflowResultResolutionScope {
  runId: string;
  activationId: string;
  turnId: string;
}

export type WorkflowResultResolutionCommand = WorkflowResultResolutionScope & {
  requestId: string;
  expectedVersion: number;
  evidenceHash: string;
} & ({ kind: 'correct'; text: string } | { kind: 'accept_partial' });

export type WorkflowResultResolution = WorkflowResultResolutionCommand & { id: string; createdAt: string };
type ResolutionKind = WorkflowResultResolutionCommand['kind'];
type ResolutionRow = WorkflowResultResolutionScope & {
  id: string;
  requestId: string;
  expectedVersion: number;
  evidenceHash: string;
  createdAt: string;
  kind: ResolutionKind;
  text: string | null;
};

const columns = `id, run_id AS runId, activation_id AS activationId, turn_id AS turnId, kind,
  request_id AS requestId, expected_version AS expectedVersion, evidence_hash AS evidenceHash, created_at AS createdAt,
  corrected_text AS text`;
const sha256 = /^[a-f0-9]{64}$/;

export function migrateWorkflowResultResolutions(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE workflow_result_resolutions (
      id TEXT PRIMARY KEY NOT NULL,
      run_id TEXT NOT NULL REFERENCES workflow_runs(id),
      activation_id TEXT NOT NULL REFERENCES workflow_activations(id),
      turn_id TEXT NOT NULL REFERENCES workflow_attempts(turn_id),
      kind TEXT NOT NULL CHECK (kind IN ('correct','accept_partial')),
      request_id TEXT NOT NULL CHECK (length(request_id) BETWEEN 1 AND 128),
      request_hash TEXT NOT NULL CHECK (length(request_hash) = 64),
      expected_version INTEGER NOT NULL CHECK (expected_version >= 1),
      evidence_hash TEXT NOT NULL CHECK (length(evidence_hash) = 64),
      corrected_text TEXT,
      created_at TEXT NOT NULL,
      UNIQUE (run_id, request_id),
      UNIQUE (run_id, activation_id, turn_id, kind),
      CHECK ((kind = 'correct' AND corrected_text IS NOT NULL AND length(corrected_text) BETWEEN 1 AND ${MAX_WORKFLOW_RESULT_LENGTH})
        OR (kind = 'accept_partial' AND corrected_text IS NULL))
    );
    PRAGMA user_version = ${WORKFLOW_RESULT_RESOLUTION_SCHEMA_VERSION};
  `);
}

export function workflowResultEvidenceHash(scope: WorkflowResultResolutionScope, format: ResultFormat, effectiveText: string): string {
  return createHash('sha256').update(JSON.stringify([scope.runId, scope.activationId, scope.turnId, format]))
    .update('\0').update(effectiveText, 'utf16le').digest('hex');
}

function requestHash(command: WorkflowResultResolutionCommand): string {
  const { runId, activationId, turnId, requestId, expectedVersion, evidenceHash, kind } = command;
  if ([runId, activationId, turnId, requestId].some(id => typeof id !== 'string' || id.length > 128 || !id.trim() ||
      id.includes('\0') || !id.isWellFormed()) ||
    !Number.isSafeInteger(expectedVersion) || expectedVersion < 1 || typeof evidenceHash !== 'string' || !sha256.test(evidenceHash) ||
    (kind !== 'correct' && kind !== 'accept_partial')) throw new RequestError('Некорректное решение по результату шага.');
  const text = kind === 'correct' ? command.text : null;
  if (kind === 'correct' && (typeof text !== 'string' || text.length > MAX_WORKFLOW_RESULT_LENGTH || !text.trim() ||
      text.includes('\0') || !text.isWellFormed())) {
    throw new RequestError('Укажите исправленный результат допустимой длины.');
  }
  return createHash('sha256').update(JSON.stringify([runId, activationId, turnId, expectedVersion, evidenceHash, kind, text])).digest('hex');
}

function resolution(row: ResolutionRow): WorkflowResultResolution {
  const { kind, text, ...record } = row;
  if (kind === 'accept_partial') return { ...record, kind };
  if (text === null) throw new Error('Stored workflow correction omitted its text');
  return { ...record, kind, text };
}

export class WorkflowResultResolutions {
  constructor(private readonly db: DatabaseSync) {}

  replay(command: WorkflowResultResolutionCommand): WorkflowResultResolution | undefined {
    return this.previous(command, requestHash(command));
  }

  /** Caller guards policy and evidence and projects the decision in the same transaction. */
  append(command: WorkflowResultResolutionCommand): WorkflowResultResolution {
    if (!this.db.isTransaction) throw new Error('Решение по результату должно сохраняться в транзакции запуска.');
    const hash = requestHash(command);
    const replay = this.previous(command, hash);
    if (replay) return replay;
    const { runId, activationId, turnId, requestId, expectedVersion, evidenceHash, kind } = command;
    const latest = this.db.prepare(`SELECT t.id, t.status FROM workflow_activations n JOIN workflow_attempts a ON a.activation_id = n.id
      JOIN turns t ON t.id = a.turn_id WHERE n.run_id = ? AND n.id = ? AND n.kind = 'agent'
      AND n.superseded_by_rework_id IS NULL ORDER BY a.number DESC LIMIT 1`).get(runId, activationId);
    if (latest?.id !== turnId || latest.status !== 'succeeded') {
      throw new RequestError('Попытка шага изменилась или ещё не завершена.');
    }
    if (this.find(command, kind) || (kind === 'correct' && this.find(command, 'accept_partial'))) {
      throw new RequestError('Для результата этой попытки решение уже сохранено.');
    }
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    const text = kind === 'correct' ? command.text : null;
    this.db.prepare(`INSERT INTO workflow_result_resolutions
      (id, run_id, activation_id, turn_id, kind, request_id, request_hash, expected_version, evidence_hash, corrected_text, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, runId, activationId, turnId, kind, requestId, hash, expectedVersion, evidenceHash, text, createdAt);
    return resolution({ id, runId, activationId, turnId, kind, requestId, expectedVersion, evidenceHash, text, createdAt });
  }

  find({ runId, activationId, turnId }: WorkflowResultResolutionScope, kind: ResolutionKind): WorkflowResultResolution | undefined {
    const row = this.db.prepare(`SELECT ${columns} FROM workflow_result_resolutions
      WHERE run_id = ? AND activation_id = ? AND turn_id = ? AND kind = ?`).get(runId, activationId, turnId, kind) as ResolutionRow | undefined;
    if (row) return resolution(row);
  }

  list(runId: string): WorkflowResultResolution[] {
    const rows = this.db.prepare(`SELECT ${columns} FROM workflow_result_resolutions WHERE run_id = ? ORDER BY rowid`)
      .all(runId) as unknown as ResolutionRow[];
    return rows.map(resolution);
  }

  effectiveText(scope: WorkflowResultResolutionScope, rawText: string): string {
    const correction = this.find(scope, 'correct');
    return correction?.kind === 'correct' ? correction.text : rawText;
  }

  private previous({ runId, requestId }: WorkflowResultResolutionCommand, hash: string): WorkflowResultResolution | undefined {
    const row = this.db.prepare(`SELECT ${columns}, request_hash AS hash FROM workflow_result_resolutions
      WHERE run_id = ? AND request_id = ?`).get(runId, requestId) as ResolutionRow & { hash: string } | undefined;
    if (!row) return;
    const { hash: storedHash, ...stored } = row;
    if (storedHash !== hash) throw new RequestError('Конфликт requestId решения по результату.');
    return resolution(stored);
  }
}
