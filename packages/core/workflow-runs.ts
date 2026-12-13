import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { BROWSER_TOOL_CAPABILITY,
  type AgentSettings, type TurnEvent, type TurnStatus } from '../contracts';
import type { BrowserInputScope } from '../contracts/browser';
import type { WorkspaceDiagnostics } from '../contracts/diagnostics';
import { incompatibleWorkflowTools } from '../contracts/workflow-tools';
export { workflowPiTools } from '../contracts/workflow-tools';
import { isWorkflowReworkFeedback, MAX_WORKFLOW_ACTIVATION_ATTEMPTS, MAX_WORKFLOW_RUN_ACTIVATIONS, supportsWorkflowRunGraph, type WorkflowActivation, type WorkflowActivationStatus, type WorkflowApproval,
  type WorkflowApprovalEvidence, type WorkflowAttempt, type WorkflowRework, type WorkflowRun, type WorkflowRunControlAction, type WorkflowRunDesiredState, type WorkflowRunRequest,
  type WorkflowRunStatus, type WorkflowRunSummary, type WorkflowSourceKind, type WorkflowAttemptInput } from '../contracts/workflow-run';
import { describeWorkflowIssue, findWorkflowParallelBlock, isWorkflowGraph, validateWorkflowGraph, workflowReviewPath, type Branch, type WorkflowGraph, type WorkflowNode,
  type WorkflowParallelBlock, type WorkflowPredicateBranch } from '../contracts/workflow';
import { RequestError } from './request-error';
import { CHECK_UNKNOWN_MESSAGE, checkOutcome, isWorkflowCheckIdentity, type WorkflowCheckApproval, type WorkflowCheckReservation, type WorkflowChecks } from './workflow-checks';
import type { WorkflowCheckOutcome } from './workflow-check-runner';
import { MAX_WORKFLOW_RESULT_LENGTH, validateWorkflowAgentResult } from './workflow-result';
import { WorkflowResultResolutions, workflowResultEvidenceHash, type WorkflowResultResolutionCommand } from './workflow-result-resolutions';
import { parallelReceipts, parallelView, WorkflowParallel, type ParallelLane } from './workflow-parallel';
export { migrateWorkflowParallel, WORKFLOW_PARALLEL_SCHEMA_VERSION } from './workflow-parallel';

const CONTROL_TARGETS: Record<WorkflowRunControlAction, WorkflowRunDesiredState> = { pause: 'paused', resume: 'running', cancel: 'cancelled' };
const TERMINAL_RUN_STATES: ReadonlySet<StoredRunStatus> = new Set(['succeeded', 'failed', 'cancelled', 'interrupted']);
const RUNNABLE = "status = 'running' OR (status = 'queued' AND desired_state <> 'paused')";
const LATEST_ATTEMPT = 'a.number = (SELECT max(previous.number) FROM workflow_attempts previous WHERE previous.activation_id = n.id)';
const CORRECTED_RESULT = `LEFT JOIN workflow_result_resolutions correction ON correction.run_id = n.run_id
  AND correction.activation_id = n.id AND correction.turn_id = t.id AND correction.kind = 'correct'`;
const PARTIAL_RESULT = `EXISTS (SELECT 1 FROM workflow_result_resolutions resolution WHERE resolution.run_id = r.id AND resolution.kind = 'accept_partial')`;
const PARALLEL_STARTED = `EXISTS (SELECT 1 FROM workflow_parallel_runs parallel
  WHERE parallel.run_id = r.id AND parallel.status <> 'pending')`;
const INVALID_REVISION='WF-403 · Ревизия схемы или позиция запуска не подтверждена. Автоматический повтор отключён.';
const REVIEW_FAIL = 'Ревизор вернул FAIL. Для продолжения схемы требуется PASS.';
const REVIEW_BLOCK = 'Ревизор вернул BLOCK. Дальнейшие шаги остановлены.';
const OBSERVED_STATUS = `CASE
    WHEN r.status = 'failed' AND ${PARTIAL_RESULT} THEN 'accepted_partial'
    WHEN r.status IN ('succeeded','failed','cancelled','interrupted') THEN r.status
    WHEN r.desired_state = 'cancelled' THEN 'cancelling'
    WHEN r.desired_state = 'paused' THEN CASE WHEN r.status = 'running' THEN 'pausing' ELSE 'paused' END
    ELSE r.status
  END`;
const RUN_COLUMNS = `r.id, r.project_id AS projectId, r.revision_id AS revisionId, r.error,
  r.desired_state AS desiredState, r.control_version AS controlVersion, ${OBSERVED_STATUS} AS status,
  r.created_at AS createdAt, r.updated_at AS updatedAt, json_extract(w.graph, '$.name') AS workflowName, w.number AS revisionNumber`;
const APPROVAL_COLUMNS = `a.id, a.run_id AS runId, a.activation_id AS activationId, n.node_id AS nodeId, r.project_id AS projectId,
  a.question, a.evidence_hash AS evidenceHash, a.evidence, a.version, n.superseded_by_rework_id AS supersededByReworkId,
  CASE WHEN a.expired_at IS NULL THEN a.status ELSE 'expired' END AS status`;
const APPROVAL_SOURCE = `workflow_approvals a JOIN workflow_activations n ON n.id = a.activation_id
  JOIN workflow_runs r ON r.id = a.run_id`;

type StartRequest = Extract<WorkflowRunRequest, { type: 'workflow.run.start' }>;
type DecideRequest = Extract<WorkflowRunRequest, { type: 'workflow.approval.decide' }>;
type ControlRequest = Extract<WorkflowRunRequest, { type: 'workflow.run.control' }>;
type RetryRequest = Extract<WorkflowRunRequest, { type: 'workflow.activation.retry' }>;
type ReworkRequest = Extract<WorkflowRunRequest, { type: 'workflow.activation.rework' }>;
type ResolveRequest = Extract<WorkflowRunRequest, { type: 'workflow.activation.correctResult' | 'workflow.activation.acceptPartial' }>;
type ValidateMcpTools = (ids: AgentSettings['mcpTools']) => void;
type StoredRunStatus = Exclude<WorkflowRunStatus, 'pausing' | 'paused' | 'cancelling' | 'accepted_partial'>;
type StoredActivationStatus = Exclude<WorkflowActivationStatus, 'queued' | 'paused'>;
type RunRow = Omit<WorkflowRunSummary, 'error'> & { error: string | null };
type RunProgress = { projectId: string; revisionId: string; status: StoredRunStatus; input: string;
  maxActivations: number; nodeId: string | null; graph: string; graphHash:string; desiredState: WorkflowRunDesiredState };
type ApprovalRow = Omit<WorkflowApproval, 'evidence' | 'supersededByReworkId'> & { evidence: string; supersededByReworkId: string | null };
type AgentTurnRow = { id: string; conversationId: string; status: TurnStatus; error: string | null; text: string; fence: string | null };
type WorkflowTurn = { runId: string; browserScope?: BrowserInputScope };
type ActiveAgent = { id: string; parked: number };
type RetryCandidate = { activationId: string; nodeId: string; number: number; projectId: string; revisionId: string; input: string };
type ReworkContext = { projectId: string; input: string; status: WorkflowRework['previousStatus']; controlVersion: number; graph: WorkflowGraph };
type ReworkCandidate = { activationId: string; nodeId: string; position: number; turnId: string; agentRevisionId: string; settings: string };
type ReworkInput = { feedback: string; previousOutput: string };
type ReviewContext = { round: number; maxAttempts: number; draft: string; review?: string };
type ReviewProgress = { round: number; returnedAt: number };
type AcceptedAgentOutput = { nodeId: string; turnId: string; text: string };
type SourceRef = { kind: WorkflowSourceKind; turnId: string };
type AttemptKey = { runId: string; activationId: string; turnId: string };
type AttemptRow = Omit<WorkflowAttempt, 'error'> & { activationId: string; error: string | null;
  started: number | null; finished: number | null; counters: string | null; hasBaseline: number; captureFailed: number | null };
type CancelTurn = { conversationId: string; turnId: string };
type ParallelActions = { events: TurnEvent[]; conversationIds: string[]; cancelTurns: CancelTurn[] };
type LinkedLane = ParallelLane & { activationId: string; turnId: string; conversationId: string; turnStatus: TurnStatus };
type LaneOutcome = { status: 'succeeded' | 'failed' | 'interrupted' | 'cancelled'; error?: string | null };
export type WorkflowStepInput = { runId: string; projectId: string; requestId: string; node: WorkflowNode; input: string;
  sources?: SourceRef[]; reworkTurnId?: string;
  instruction?: string; rework?: ReworkInput; reviewContext?: ReviewContext; previousOutput?: AcceptedAgentOutput };
type Advance = {
  integrityFailure?:string;
  conversationId?: string;
  event?: TurnEvent;
  reschedule?: true;
  cancelTurn?: CancelTurn;
  check?: WorkflowCheckReservation;
  cancelCheck?: string;
  parallel?: ParallelActions;
};
type CheckCapacity = { available: boolean; active: (activationId: string) => boolean };
type FinalCheck = ReturnType<typeof checkOutcome>;
type ResultRecovery = NonNullable<WorkflowActivation['resultRecovery']>;

function resultError(node: WorkflowNode, text: string): string | undefined {
  const validation = validateWorkflowAgentResult(node.resultFormat ?? 'text', text);
  if (!validation.ok) return validation.error;
  if (node.reviewPolicy === 'require_pass' && validation.result?.format === 'verdict') {
    switch (validation.result.value.verdict) {
      case 'FAIL': return REVIEW_FAIL;
      case 'BLOCK': return REVIEW_BLOCK;
    }
  }
}

function linkedLane(lane: ParallelLane): LinkedLane {
  const { activationId, turnId, conversationId, turnStatus } = lane;
  if (!activationId || !turnId || !conversationId || !turnStatus) throw new Error('Workflow lane omitted its turn');
  return { ...lane, activationId, turnId, conversationId, turnStatus };
}

function laneOutcome(lane: LinkedLane, node: WorkflowNode): LaneOutcome | undefined {
  if (lane.status && lane.status !== 'running') return { status: lane.status, error: lane.error };
  if (lane.fence) return { status: 'interrupted', error: 'Остановка процесса Pi не подтверждена.' };
  switch (lane.turnStatus) {
    case 'queued':
    case 'running':
    case 'cancelling': return;
    case 'succeeded': {
      const error = resultError(node, lane.text ?? '');
      return error ? { status: 'failed', error } : { status: 'succeeded' };
    }
    case 'failed':
    case 'cancelled':
    case 'interrupted': return { status: lane.turnStatus, error: lane.turnError };
  }
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function summary({ error, ...row }: RunRow): WorkflowRunSummary {
  return { ...row, ...(error ? { error } : {}) };
}

function approval({ evidence, supersededByReworkId, ...row }: ApprovalRow): WorkflowApproval {
  return { ...row, evidence: JSON.parse(evidence) as WorkflowApprovalEvidence, ...(supersededByReworkId ? { supersededByReworkId } : {}) };
}

function branchTarget(graph: WorkflowGraph, id: string, branch: Branch): string {
  const edge = graph.edges.find(item => item.source === id && item.branch === branch);
  if (!edge) throw new Error('Published workflow omitted a branch');
  return edge.target;
}

function reviewDraftSource(path: readonly WorkflowNode[], before: number): WorkflowNode | undefined {
  return path.slice(0, before).findLast(step => !step.reviewRetry);
}

export function requireWorkflowBrowserCapability(node: WorkflowNode, settings: AgentSettings): void {
  if (!settings.piTools.includes(BROWSER_TOOL_CAPABILITY)) {
    throw new RequestError(`Для шага «${node.label}» включите браузер в опубликованной ревизии агента.`);
  }
}

function supportsWorkflowTools(settings: AgentSettings): boolean {
  return incompatibleWorkflowTools(settings).length === 0;
}

function requireMcpTools(ids: AgentSettings['mcpTools'], validate?: ValidateMcpTools): void {
  if (!ids.length) return;
  if (!validate) throw new RequestError('Не удалось проверить разрешения MCP для схемы.');
  validate(ids);
}

function isAcyclic(graph: WorkflowGraph): boolean {
  if (graph.nodes.some(node => node.reviewRetry)) return false;
  const withoutVisitLimits = { ...graph, nodes: graph.nodes.map(node => ({ ...node, maxVisits: undefined })) };
  const agents = new Set(graph.nodes.flatMap(node => node.agentRevisionId ? [node.agentRevisionId] : []));
  return !validateWorkflowGraph(withoutVisitLimits, agents).some(issue => issue.code === 'cycle');
}

export function migrateWorkflowRuns(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE workflow_runs (
      id TEXT PRIMARY KEY NOT NULL,
      project_id TEXT NOT NULL REFERENCES projects(id),
      revision_id TEXT NOT NULL REFERENCES workflow_revisions(id),
      request_id TEXT NOT NULL,
      request_hash TEXT NOT NULL CHECK (length(request_hash) = 64),
      status TEXT NOT NULL CHECK (status IN ('queued','running','waiting_approval','succeeded','failed','cancelled','interrupted')),
      input TEXT NOT NULL,
      max_activations INTEGER NOT NULL CHECK (max_activations > 0),
      node_id TEXT,
      error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (project_id, request_id)
    );
    CREATE TABLE workflow_activations (
      id TEXT PRIMARY KEY NOT NULL,
      run_id TEXT NOT NULL REFERENCES workflow_runs(id),
      node_id TEXT NOT NULL,
      visit_no INTEGER NOT NULL CHECK (visit_no > 0),
      label TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('start','agent','approval','end')),
      status TEXT NOT NULL CHECK (status IN ('running','waiting_approval','succeeded','failed','cancelled','interrupted')),
      error TEXT,
      UNIQUE (run_id, node_id, visit_no)
    );
    CREATE UNIQUE INDEX workflow_single_agent ON workflow_activations ((1)) WHERE status = 'running';
    CREATE TABLE workflow_attempts (
      activation_id TEXT NOT NULL REFERENCES workflow_activations(id),
      number INTEGER NOT NULL CHECK (number > 0),
      turn_id TEXT NOT NULL UNIQUE REFERENCES turns(id),
      PRIMARY KEY (activation_id, number)
    );
    CREATE TABLE workflow_approvals (
      id TEXT PRIMARY KEY NOT NULL,
      run_id TEXT NOT NULL REFERENCES workflow_runs(id),
      activation_id TEXT NOT NULL UNIQUE REFERENCES workflow_activations(id),
      question TEXT NOT NULL,
      evidence_hash TEXT NOT NULL CHECK (length(evidence_hash) = 64),
      evidence TEXT NOT NULL CHECK (json_valid(evidence)),
      version INTEGER NOT NULL CHECK (version > 0),
      status TEXT NOT NULL CHECK (status IN ('pending','approved','rejected')),
      decision_request_id TEXT,
      CHECK ((status = 'pending') = (decision_request_id IS NULL))
    );
    CREATE INDEX workflow_approvals_by_run ON workflow_approvals(run_id);
    ALTER TABLE conversations ADD COLUMN managed_workflow_run_id TEXT REFERENCES workflow_runs(id);
    PRAGMA user_version = 8;
  `);
}

export function migrateWorkflowControl(db: DatabaseSync): void {
  db.exec(`
    ALTER TABLE workflow_runs ADD COLUMN desired_state TEXT NOT NULL DEFAULT 'running' CHECK (desired_state IN ('running','paused','cancelled'));
    ALTER TABLE workflow_runs ADD COLUMN control_version INTEGER NOT NULL DEFAULT 1 CHECK (control_version > 0);
    ALTER TABLE workflow_activations ADD COLUMN parked INTEGER NOT NULL DEFAULT 0
      CHECK (parked IN (0, 1) AND (parked = 0 OR (kind = 'agent' AND status = 'running')));
    DROP INDEX workflow_single_agent;
    CREATE UNIQUE INDEX workflow_single_agent ON workflow_activations ((1)) WHERE status = 'running' AND parked = 0;
    ALTER TABLE workflow_approvals ADD COLUMN expired_at TEXT CHECK (expired_at IS NULL OR status = 'pending');
    CREATE TABLE workflow_run_controls (
      run_id TEXT NOT NULL REFERENCES workflow_runs(id),
      request_id TEXT NOT NULL,
      action TEXT NOT NULL CHECK (action IN ('pause','resume','cancel')),
      expected_version INTEGER NOT NULL CHECK (expected_version > 0),
      PRIMARY KEY (run_id, request_id)
    );
  `);
}

export function migrateWorkflowPredicates(db: DatabaseSync): void {
  // Rebuild the parent and both referencing tables together with foreign keys enabled.
  db.exec(`
    CREATE TABLE workflow_activations_v11 (
      id TEXT PRIMARY KEY NOT NULL,
      run_id TEXT NOT NULL REFERENCES workflow_runs(id),
      node_id TEXT NOT NULL,
      visit_no INTEGER NOT NULL CHECK (visit_no > 0),
      label TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('start','agent','approval','end','condition','check')),
      status TEXT NOT NULL CHECK (status IN ('running','waiting_approval','succeeded','failed','cancelled','interrupted')),
      error TEXT,
      parked INTEGER NOT NULL DEFAULT 0 CHECK (parked IN (0, 1) AND (parked = 0 OR (kind = 'agent' AND status = 'running'))),
      branch TEXT CHECK (branch IS NULL OR (kind = 'condition' AND branch IN ('yes','no')) OR (kind = 'check' AND branch IN ('pass','fail','block'))),
      UNIQUE (run_id, node_id, visit_no)
    );
    INSERT INTO workflow_activations_v11 (rowid, id, run_id, node_id, visit_no, label, kind, status, error, parked)
      SELECT rowid, id, run_id, node_id, visit_no, label, kind, status, error, parked FROM workflow_activations;
    CREATE TABLE workflow_attempts_v11 (
      activation_id TEXT NOT NULL REFERENCES workflow_activations_v11(id),
      number INTEGER NOT NULL CHECK (number > 0),
      turn_id TEXT NOT NULL UNIQUE REFERENCES turns(id),
      PRIMARY KEY (activation_id, number)
    );
    INSERT INTO workflow_attempts_v11 (rowid, activation_id, number, turn_id)
      SELECT rowid, activation_id, number, turn_id FROM workflow_attempts;
    CREATE TABLE workflow_approvals_v11 (
      id TEXT PRIMARY KEY NOT NULL,
      run_id TEXT NOT NULL REFERENCES workflow_runs(id),
      activation_id TEXT NOT NULL UNIQUE REFERENCES workflow_activations_v11(id),
      question TEXT NOT NULL,
      evidence_hash TEXT NOT NULL CHECK (length(evidence_hash) = 64),
      evidence TEXT NOT NULL CHECK (json_valid(evidence)),
      version INTEGER NOT NULL CHECK (version > 0),
      status TEXT NOT NULL CHECK (status IN ('pending','approved','rejected')),
      decision_request_id TEXT,
      expired_at TEXT CHECK (expired_at IS NULL OR status = 'pending'),
      CHECK ((status = 'pending') = (decision_request_id IS NULL))
    );
    INSERT INTO workflow_approvals_v11 (rowid, id, run_id, activation_id, question, evidence_hash, evidence, version, status, decision_request_id, expired_at)
      SELECT rowid, id, run_id, activation_id, question, evidence_hash, evidence, version, status, decision_request_id, expired_at FROM workflow_approvals;
    DROP TABLE workflow_approvals;
    DROP TABLE workflow_attempts;
    DROP TABLE workflow_activations;
    ALTER TABLE workflow_activations_v11 RENAME TO workflow_activations;
    ALTER TABLE workflow_attempts_v11 RENAME TO workflow_attempts;
    ALTER TABLE workflow_approvals_v11 RENAME TO workflow_approvals;
    CREATE UNIQUE INDEX workflow_single_agent ON workflow_activations ((1)) WHERE status = 'running' AND parked = 0;
    CREATE INDEX workflow_approvals_by_run ON workflow_approvals(run_id);
  `);
}

export function migrateWorkflowRework(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE workflow_reworks (
      id TEXT PRIMARY KEY NOT NULL,
      run_id TEXT NOT NULL UNIQUE REFERENCES workflow_runs(id),
      request_id TEXT NOT NULL,
      request_hash TEXT NOT NULL CHECK (length(request_hash) = 64),
      source_activation_id TEXT NOT NULL REFERENCES workflow_activations(id),
      expected_turn_id TEXT NOT NULL REFERENCES turns(id),
      expected_version INTEGER NOT NULL CHECK (expected_version > 0),
      replacement_activation_id TEXT NOT NULL UNIQUE REFERENCES workflow_activations(id),
      feedback TEXT NOT NULL CHECK (length(feedback) BETWEEN 1 AND 2048),
      previous_output TEXT NOT NULL CHECK (length(previous_output) <= 16000),
      previous_status TEXT NOT NULL CHECK (previous_status IN ('succeeded','failed')),
      created_at TEXT NOT NULL
    );
    ALTER TABLE workflow_activations ADD COLUMN superseded_by_rework_id TEXT REFERENCES workflow_reworks(id);
    PRAGMA user_version = 15;
  `);
}

export class WorkflowRuns {
  private readonly results: WorkflowResultResolutions;
  private readonly parallel: WorkflowParallel;
  private browserScope?: BrowserInputScope;

  constructor(
    private readonly db: DatabaseSync,
    private readonly transaction: <T>(operation: () => T) => T,
    private readonly enqueueStep: (step: WorkflowStepInput) => TurnEvent,
    private readonly checks: WorkflowChecks,
  ) {
    this.results = new WorkflowResultResolutions(db);
    this.parallel = new WorkflowParallel(db);
  }

  /** Detect local corruption, not an authenticity proof. Never repair an executable graph in place. */
  private verifyRunGraph(runId:string){
    const row=this.db.prepare(`SELECT w.graph,w.graph_hash FROM workflow_runs r
      JOIN workflow_revisions w ON w.id=r.revision_id WHERE r.id=?`).get(runId);
    if(!row||typeof row.graph!=='string'||digest(row.graph)!==row.graph_hash)throw new RequestError(INVALID_REVISION);
  }

  private quarantine(id:string,projectId:string):Advance{
    // This run is isolated. No attempt, check, browser action or new branch is created.
    for(const execution of this.db.prepare("SELECT activation_id,status FROM workflow_check_executions WHERE run_id=? AND status IN ('queued','dispatched')").all(id)){
      if(execution.status==='queued')this.checks.finish(String(execution.activation_id),'queued',{status:'cancelled'});
      else this.checks.finish(String(execution.activation_id),'dispatched',{status:'unknown',reason:'runner-unconfirmed'});
    }
    this.db.prepare(`UPDATE turns SET status='cancelled',error=? WHERE dispatched=0 AND status='queued'
      AND conversation_id IN (SELECT id FROM conversations WHERE managed_workflow_run_id=?)`).run(INVALID_REVISION,id);
    this.db.prepare(`UPDATE workflow_activations SET status='interrupted',parked=0,error=?
      WHERE run_id=? AND status='running' AND superseded_by_rework_id IS NULL`).run(INVALID_REVISION,id);
    this.runState(id,'interrupted',null,INVALID_REVISION);
    return {integrityFailure:projectId,reschedule:true};
  }

  start({ projectId, revisionId, requestId, input, checkApprovalId, worktreeProjectIds }: StartRequest, approval?: WorkflowCheckApproval,
    validateMcpTools?: ValidateMcpTools): string {
    const requestHash = digest(JSON.stringify({ revisionId, input, checkApprovalId, worktreeProjectIds }));
    return this.transaction(() => {
      const existing = this.db.prepare('SELECT id, request_hash FROM workflow_runs WHERE project_id = ? AND request_id = ?').get(projectId, requestId);
      if (existing) {
        if (existing.request_hash !== requestHash) throw new RequestError('Конфликт requestId запуска схемы.');
        return String(existing.id);
      }
      if (!this.db.prepare('SELECT 1 FROM projects WHERE id = ?').get(projectId)) throw new RequestError('Проект не найден.');
      const revision = this.db.prepare('SELECT graph,graph_hash FROM workflow_revisions WHERE id = ?').get(revisionId);
      if (!revision) throw new RequestError('Опубликованная ревизия схемы не найдена.');
      if(typeof revision.graph!=='string'||digest(revision.graph)!==revision.graph_hash)throw new RequestError(INVALID_REVISION);
      const graph: unknown = JSON.parse(String(revision.graph));
      if (!isWorkflowGraph(graph)) throw new RequestError('Некорректный граф опубликованной схемы.');
      if (!supportsWorkflowRunGraph(graph)) throw new RequestError('Настройте условия и проверки перед запуском.');
      const revisions = new Set<string>();
      const browserNodes = new Map(graph.nodes.flatMap(node => node.browser && node.agentRevisionId
        ? [[node.agentRevisionId, node]] as const : []));
      const mcpSelections: Array<AgentSettings['mcpTools']> = [];
      for (const node of graph.nodes) {
        if (!node.agentRevisionId || revisions.has(node.agentRevisionId)) continue;
        const row = this.db.prepare('SELECT settings FROM agent_revisions WHERE id = ?').get(node.agentRevisionId);
        if (!row) continue;
        const settings = JSON.parse(String(row.settings)) as AgentSettings;
        if (!supportsWorkflowTools(settings)) {
          throw new RequestError(`Шаг «${node.label}» не поддерживает инструменты ${incompatibleWorkflowTools(settings).join(', ')}.`);
        }
        if (settings.piTools.includes('powershell') && process.platform !== 'win32') {
          throw new RequestError(`Для шага «${node.label}» с PowerShell необходима Windows.`);
        }
        const browserNode = browserNodes.get(node.agentRevisionId);
        if (browserNode) requireWorkflowBrowserCapability(browserNode, settings);
        if (settings.mcpTools.length) mcpSelections.push(settings.mcpTools);
        revisions.add(node.agentRevisionId);
      }
      const issue = validateWorkflowGraph(graph, revisions)[0];
      if (issue) throw new RequestError(describeWorkflowIssue(issue, graph));
      const parallel = findWorkflowParallelBlock(graph);
      if (parallel && mcpSelections.length) throw new RequestError('Инструменты MCP доступны в последовательных схемах.');
      if (!parallel && worktreeProjectIds) throw new RequestError('Рабочие копии относятся к параллельной схеме.');
      for (const selection of mcpSelections) requireMcpTools(selection, validateMcpTools);
      const executable = graph.nodes.filter(node => node.executableCheck);
      if (executable.length) {
        const approved = new Map(approval?.checks.map(check => [check.nodeId, check]));
        if (!checkApprovalId || approval?.id !== checkApprovalId || approval.projectId !== projectId || approval.revisionId !== revisionId ||
            approval.expiresAt <= Date.now() || approval.checks.length !== executable.length || approved.size !== executable.length ||
            executable.some(node => {
              const identity = approved.get(node.id);
              return !node.executableCheck || !identity || !isWorkflowCheckIdentity(identity) ||
                identity.timeoutMs !== node.executableCheck.timeoutMs || JSON.stringify(identity.args) !== JSON.stringify(node.executableCheck.args);
            })) throw new RequestError('Подтвердите текущую конфигурацию исполняемых проверок.');
        if (this.db.prepare('SELECT 1 FROM workflow_runs WHERE check_approval_id = ?').get(checkApprovalId)) {
          throw new RequestError('Подтверждение исполняемых проверок уже использовано.');
        }
      } else if (checkApprovalId !== undefined) throw new RequestError('Подтверждение относится к другой конфигурации проверок.');
      const start = graph.nodes.find(node => node.kind === 'start')!;
      const id = randomUUID();
      const now = new Date().toISOString();
      const maxActivations = graph.nodes.some(node => node.maxVisits !== undefined || node.reviewRetry)
        ? MAX_WORKFLOW_RUN_ACTIVATIONS : graph.nodes.length;
      this.db.prepare(`INSERT INTO workflow_runs
        (id, project_id, revision_id, request_id, request_hash, status, input, max_activations, node_id, created_at, updated_at, check_approval_id)
        VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?)`)
        .run(id, projectId, revisionId, requestId, requestHash, input, maxActivations, start.id, now, now, checkApprovalId ?? null);
      if (executable.length && approval) this.checks.authorize(id, approval);
      if (parallel && worktreeProjectIds) this.parallel.create(id, projectId, parallel, worktreeProjectIds);
      return id;
    });
  }

  list(projectId?: string): WorkflowRunSummary[] {
    const rows = this.db.prepare(`SELECT ${RUN_COLUMNS} FROM workflow_runs r JOIN workflow_revisions w ON w.id = r.revision_id
      ${projectId === undefined ? '' : 'WHERE r.project_id = ?'} ORDER BY r.rowid DESC`)
      .all(...(projectId === undefined ? [] : [projectId])) as RunRow[];
    return rows.map(summary);
  }

  diagnostics(): WorkspaceDiagnostics['workflowCounts'] {
    const counts = this.db.prepare(`SELECT
      count(*) FILTER (WHERE observed = 'running') AS running,
      count(*) FILTER (WHERE observed = 'paused') AS paused,
      count(*) FILTER (WHERE observed = 'waiting_approval') AS waitingApproval
      FROM (SELECT ${OBSERVED_STATUS} AS observed FROM workflow_runs r)`).get() as WorkspaceDiagnostics['workflowCounts'];
    return { ...counts };
  }

  control({ runId, requestId, action, expectedVersion, instruction }: ControlRequest): void {
    const encoded = instruction ? JSON.stringify({ nodeId: instruction.nodeId, text: instruction.text }) : null;
    this.transaction(() => {
      const current = this.db.prepare(`SELECT status, desired_state AS desiredState, control_version AS controlVersion
        FROM workflow_runs WHERE id = ?`).get(runId) as { status: StoredRunStatus; desiredState: WorkflowRunDesiredState; controlVersion: number } | undefined;
      if (!current) throw new RequestError('Запуск схемы не найден.');
      const existing = this.db.prepare('SELECT action, expected_version AS expectedVersion, instruction FROM workflow_run_controls WHERE run_id = ? AND request_id = ?')
        .get(runId, requestId);
      if (existing) {
        if (existing.action !== action || existing.expectedVersion !== expectedVersion || existing.instruction !== encoded) throw new RequestError('Конфликт requestId управления запуском.');
        return;
      }
      const desiredState = CONTROL_TARGETS[action];
      if (current.controlVersion !== expectedVersion || TERMINAL_RUN_STATES.has(current.status) ||
          current.desiredState === 'cancelled' || current.desiredState === desiredState) {
        throw new RequestError('Состояние запуска изменилось. Обновите запуск и повторите.');
      }
      const now = new Date().toISOString();
      if (instruction && (action !== 'resume' || !isWorkflowReworkFeedback(instruction.text) ||
          current.status !== 'queued' || current.desiredState !== 'paused' ||
          !instruction.nodeId || this.get(runId).nextNodeId !== instruction.nodeId)) {
        throw new RequestError('Следующий шаг изменился или уже запущен. Обновите запуск.');
      }
      this.db.prepare('INSERT INTO workflow_run_controls (run_id, request_id, action, expected_version, instruction) VALUES (?, ?, ?, ?, ?)')
        .run(runId, requestId, action, expectedVersion, encoded);
      this.db.prepare('UPDATE workflow_runs SET desired_state = ?, control_version = control_version + 1, updated_at = ? WHERE id = ?')
        .run(desiredState, now, runId);
      if (action === 'cancel' && current.status === 'waiting_approval') {
        this.db.prepare(`UPDATE workflow_approvals SET expired_at = ?, version = version + 1
          WHERE run_id = ? AND status = 'pending' AND expired_at IS NULL
            AND activation_id IN (SELECT id FROM workflow_activations WHERE superseded_by_rework_id IS NULL)`)
          .run(now, runId);
        this.db.prepare("UPDATE workflow_activations SET status = 'cancelled' WHERE run_id = ? AND status = 'waiting_approval' AND superseded_by_rework_id IS NULL")
          .run(runId);
        this.runState(runId, 'cancelled', null);
      }
    });
  }

  retry({ runId, activationId, requestId, expectedAttempt }: RetryRequest): TurnEvent | undefined {
    return this.transaction(() => {
      const previous = this.db.prepare(`SELECT a.number FROM workflow_attempts a
        JOIN workflow_activations n ON n.id = a.activation_id JOIN commands c ON c.turn_id = a.turn_id
        WHERE n.run_id = ? AND n.id = ? AND c.request_id = ?`).get(runId, activationId, requestId);
      if (previous) {
        if (previous.number !== expectedAttempt + 1) throw new RequestError('Конфликт requestId повтора шага.');
        return;
      }
      this.verifyRunGraph(runId);
      const candidate = this.retryCandidate(runId);
      if (!candidate || candidate.activationId !== activationId) throw new RequestError('Для этого шага безопасный повтор недоступен.');
      if (candidate.number !== expectedAttempt) throw new RequestError('Попытка шага изменилась. Обновите запуск и повторите.');
      if (candidate.number >= MAX_WORKFLOW_ACTIVATION_ATTEMPTS) throw new RequestError('Исчерпан лимит попыток шага.');

      const revision = this.db.prepare('SELECT graph FROM workflow_revisions WHERE id = ?').get(candidate.revisionId);
      const graph = JSON.parse(String(revision?.graph)) as WorkflowGraph;
      const node = graph.nodes.find(item => item.id === candidate.nodeId && item.kind === 'agent');
      if (!node) throw new Error('Published workflow omitted the failed agent node');

      const prior = this.db.prepare('SELECT feedback, previous_output AS previousOutput, expected_turn_id AS turnId FROM workflow_reworks WHERE replacement_activation_id = ?')
        .get(activationId) as (ReworkInput & { turnId: string }) | undefined;
      const rework = prior && { feedback: prior.feedback, previousOutput: prior.previousOutput };
      const event = this.enqueueStep({ runId, projectId: candidate.projectId, requestId, node, input: candidate.input,
        rework, reworkTurnId: prior?.turnId, instruction: this.instruction(runId, activationId), ...this.stepContext(runId, graph, node) });
      this.db.prepare('INSERT INTO workflow_attempts (activation_id, number, turn_id) VALUES (?, ?, ?)')
        .run(activationId, candidate.number + 1, event.turn.id);
      this.db.prepare("UPDATE workflow_activations SET status = 'running', parked = 1, error = NULL WHERE id = ?").run(activationId);
      this.db.prepare('UPDATE workflow_runs SET control_version = control_version + 1 WHERE id = ?').run(runId);
      this.runState(runId, 'queued', node.id);
      return event;
    });
  }

  rework({ runId, activationId, expectedTurnId, expectedVersion, requestId, feedback }: ReworkRequest,
    validateMcpTools?: ValidateMcpTools): TurnEvent | undefined {
    if (!isWorkflowReworkFeedback(feedback)) throw new RequestError('Введите обратную связь для доработки.');
    const requestHash = digest(JSON.stringify({ activationId, expectedTurnId, expectedVersion, feedback }));
    return this.transaction(() => {
      const prior = this.db.prepare('SELECT request_id AS requestId, request_hash AS requestHash FROM workflow_reworks WHERE run_id = ?')
        .get(runId);
      if (prior) {
        if (prior.requestId !== requestId) throw new RequestError('В этом запуске уже была доработка.');
        if (prior.requestHash !== requestHash) throw new RequestError('Конфликт requestId доработки.');
        return;
      }
      this.verifyRunGraph(runId);
      const context = this.reworkContext(runId);
      if (!context) throw new RequestError('Доработка доступна в завершившемся запуске без неизвестных исходов и циклов.');
      if (context.controlVersion !== expectedVersion) throw new RequestError('Версия запуска изменилась. Обновите запуск и повторите.');
      const source = this.reworkCandidates(runId, context.graph).find(candidate => candidate.activationId === activationId);
      if (!source || source.turnId !== expectedTurnId) throw new RequestError('Результат шага изменился или недоступен для доработки.');
      const settings = JSON.parse(source.settings) as AgentSettings;
      requireMcpTools(settings.mcpTools, validateMcpTools);
      const node = context.graph.nodes.find(item => item.id === source.nodeId)!;
      const previousOutput = this.db.prepare(`SELECT substr(coalesce(correction.corrected_text, substr(t.text, t.workflow_output_start)), 1, ?) AS output
        FROM turns t LEFT JOIN workflow_result_resolutions correction ON correction.run_id = ? AND correction.activation_id = ?
          AND correction.turn_id = t.id AND correction.kind = 'correct' WHERE t.id = ?`)
        .get(MAX_WORKFLOW_RESULT_LENGTH, runId, source.activationId, source.turnId)?.output;
      if (typeof previousOutput !== 'string') throw new Error('Missing rework result');
      const id = randomUUID();
      const replacementId = randomUUID();
      const number = Number(this.db.prepare('SELECT max(visit_no) AS visit FROM workflow_activations WHERE run_id = ? AND node_id = ?')
        .get(runId, node.id)?.visit ?? 0) + 1;
      this.db.prepare(`INSERT INTO workflow_activations (id, run_id, node_id, visit_no, label, kind, status, parked)
        VALUES (?, ?, ?, ?, ?, 'agent', 'running', 1)`).run(replacementId, runId, node.id, number, node.label);
      this.db.prepare(`INSERT INTO workflow_reworks (id, run_id, request_id, request_hash, source_activation_id, expected_turn_id,
        expected_version, replacement_activation_id, feedback, previous_output, previous_status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, runId, requestId, requestHash, activationId, expectedTurnId, expectedVersion, replacementId,
          feedback, previousOutput, context.status, new Date().toISOString());
      this.db.prepare(`UPDATE workflow_activations SET superseded_by_rework_id = ?
        WHERE run_id = ? AND rowid >= ? AND id <> ? AND superseded_by_rework_id IS NULL`)
        .run(id, runId, source.position, replacementId);
      const event = this.enqueueStep({
        runId, projectId: context.projectId, requestId, node, input: context.input, reworkTurnId: expectedTurnId, rework: { feedback, previousOutput },
        ...this.stepContext(runId, context.graph, node),
      });
      this.db.prepare('INSERT INTO workflow_attempts (activation_id, number, turn_id) VALUES (?, 1, ?)').run(replacementId, event.turn.id);
      this.db.prepare('UPDATE workflow_runs SET control_version = control_version + 1 WHERE id = ?').run(runId);
      this.runState(runId, 'queued', node.id);
      return event;
    });
  }

  private reworkContext(runId: string): ReworkContext | undefined {
    const row = this.db.prepare(`SELECT r.project_id AS projectId, r.input, r.status, r.control_version AS controlVersion, w.graph
      FROM workflow_runs r JOIN workflow_revisions w ON w.id = r.revision_id
      WHERE r.id = ? AND r.status IN ('succeeded','failed') AND r.desired_state = 'running'
        AND NOT ${PARTIAL_RESULT}
        AND NOT EXISTS (SELECT 1 FROM workflow_parallel_runs parallel WHERE parallel.run_id = r.id)
        AND NOT EXISTS (SELECT 1 FROM workflow_reworks previous WHERE previous.run_id = r.id)
        AND NOT EXISTS (SELECT 1 FROM workflow_activations pending WHERE pending.run_id = r.id AND pending.superseded_by_rework_id IS NULL
          AND pending.status IN ('running','waiting_approval','interrupted','cancelled'))
        AND NOT EXISTS (SELECT 1 FROM workflow_approvals pending WHERE pending.run_id = r.id
          AND pending.status = 'pending' AND pending.expired_at IS NULL)
        AND NOT EXISTS (
          SELECT 1 FROM workflow_activations n JOIN workflow_attempts a ON a.activation_id = n.id
          JOIN turns t ON t.id = a.turn_id JOIN conversations c ON c.id = t.conversation_id
          WHERE n.run_id = r.id AND n.superseded_by_rework_id IS NULL
            AND (c.runtime_fence IS NOT NULL OR t.status IN ('queued','running','cancelling','interrupted'))
        )`).get(runId) as (Omit<ReworkContext, 'graph'> & { graph: string }) | undefined;
    if (!row) return;
    const graph = JSON.parse(row.graph) as unknown;
    if (!isWorkflowGraph(graph) || graph.nodes.some(node => node.executableCheck !== undefined) || !isAcyclic(graph)) return;
    return { ...row, graph };
  }

  private reworkCandidates(runId: string, graph: WorkflowGraph): ReworkCandidate[] {
    const nodes = new Map(graph.nodes.map(node => [node.id, node]));
    const candidates = this.db.prepare(`SELECT n.id AS activationId, n.node_id AS nodeId, n.rowid AS position,
      t.id AS turnId, c.agent_revision_id AS agentRevisionId, revision.settings
      FROM workflow_activations n JOIN workflow_attempts a ON a.activation_id = n.id AND ${LATEST_ATTEMPT}
      JOIN turns t ON t.id = a.turn_id JOIN conversations c ON c.id = t.conversation_id
      JOIN agent_revisions revision ON revision.id = c.agent_revision_id
      WHERE n.run_id = ? AND n.superseded_by_rework_id IS NULL AND n.kind = 'agent'
        AND n.status = 'succeeded' AND t.status = 'succeeded' AND c.runtime_fence IS NULL
        AND c.managed_workflow_run_id = n.run_id`).all(runId) as ReworkCandidate[];
    return candidates.filter(candidate => {
      const node = nodes.get(candidate.nodeId);
      const settings = JSON.parse(candidate.settings) as AgentSettings;
      return node?.kind === 'agent' && node.agentRevisionId === candidate.agentRevisionId &&
        supportsWorkflowTools(settings);
    });
  }

  get(id: string): WorkflowRun {
    const row = this.db.prepare(`SELECT ${RUN_COLUMNS}, r.input, r.max_activations AS maxActivations, w.graph,
      CASE WHEN r.status = 'queued' AND r.desired_state = 'paused'
        AND NOT EXISTS (SELECT 1 FROM workflow_activations n WHERE n.run_id = r.id AND n.node_id = r.node_id
          AND n.status = 'running' AND n.superseded_by_rework_id IS NULL)
        AND NOT EXISTS (SELECT 1 FROM workflow_run_controls c WHERE c.run_id = r.id AND c.instruction IS NOT NULL AND c.instructed_activation IS NULL)
        THEN r.node_id END AS pendingNodeId
      FROM workflow_runs r JOIN workflow_revisions w ON w.id = r.revision_id WHERE r.id = ?`)
      .get(id) as (RunRow & Pick<WorkflowRun, 'input' | 'maxActivations'> & { graph: string; pendingNodeId: string | null }) | undefined;
    if (!row) throw new RequestError('Запуск схемы не найден.');
    const { input, maxActivations, graph, pendingNodeId, ...overview } = row;
    const parsedGraph = JSON.parse(graph) as WorkflowGraph;
    const formats = new Map(parsedGraph.nodes.filter(node => node.kind === 'agent').map(node => [node.id, node.resultFormat ?? 'text']));
    const browserNodes = new Set(parsedGraph.nodes.filter(node => node.browser).map(node => node.id));
    const activations = this.db.prepare(`SELECT n.id, n.node_id AS nodeId, n.label, n.kind, n.error, n.branch, n.visit_no AS visitNumber,
      n.superseded_by_rework_id AS supersededByReworkId,
      CASE WHEN n.parked = 1 THEN CASE WHEN ? = 'paused' THEN 'paused' ELSE 'queued' END ELSE n.status END AS status,
      (SELECT json_group_array(json_object('name', tool.value ->> '$.name', 'status', tool.value ->> '$.status'))
        FROM json_each(t.activity, '$.tools') tool WHERE tool.value ->> '$.name' IN ('edit','write','powershell')) AS actions,
      t.id AS turnId, t.conversation_id AS conversationId, substr(t.text, t.workflow_output_start, ?) AS text, correction.corrected_text AS correctedText
      FROM workflow_activations n LEFT JOIN workflow_attempts a ON a.activation_id = n.id AND ${LATEST_ATTEMPT}
      LEFT JOIN turns t ON t.id = a.turn_id ${CORRECTED_RESULT} WHERE n.run_id = ? ORDER BY n.rowid`)
      .all(overview.desiredState, MAX_WORKFLOW_RESULT_LENGTH, id) as unknown as (Omit<WorkflowActivation,
        'turnId' | 'conversationId' | 'text' | 'error' | 'branch' | 'resultFormat' | 'result' | 'attempts' |
        'canRetry' | 'visitNumber' | 'canRework' | 'supersededByReworkId' | 'checkExecution'> &
        { actions: string; turnId: string | null; conversationId: string | null; text: string | null; error: string | null;
          branch: WorkflowPredicateBranch | null; visitNumber: number; supersededByReworkId: string | null; correctedText: string | null })[];
    const approvals = this.db.prepare(`SELECT ${APPROVAL_COLUMNS} FROM ${APPROVAL_SOURCE} WHERE a.run_id = ? ORDER BY a.rowid`)
      .all(id) as unknown as ApprovalRow[];
    const attempts = this.attemptHistory(id);
    const checks = this.checks.forRun(id);
    const recovering = overview.status === 'failed' ? this.resultRecoveryCandidate(id) : undefined;
    const partial = overview.status === 'accepted_partial' ? this.results.list(id).find(item => item.kind === 'accept_partial') : undefined;
    const candidate = overview.status === 'failed' ? this.retryCandidate(id) : undefined;
    const retryableId = candidate && candidate.number < MAX_WORKFLOW_ACTIVATION_ATTEMPTS ? candidate.activationId : undefined;
    const rework = this.db.prepare(`SELECT id, source_activation_id AS sourceActivationId, replacement_activation_id AS replacementActivationId,
      feedback, previous_status AS previousStatus, created_at AS createdAt FROM workflow_reworks WHERE run_id = ?`)
      .get(id) as WorkflowRework | undefined;
    const context = !rework && (overview.status === 'succeeded' || overview.status === 'failed') ? this.reworkContext(id) : undefined;
    const reworkable = new Set(context ? this.reworkCandidates(id, context.graph).map(item => item.activationId) : []);
    const projected = activations.map(({ actions, turnId, conversationId, text, correctedText, error, branch, visitNumber, supersededByReworkId, ...activation }) => {
        const resultFormat = formats.get(activation.nodeId);
        const effectiveText = correctedText ?? text;
        const validated = resultFormat && resultFormat !== 'text' && effectiveText !== null &&
          (activation.status === 'succeeded' || error === REVIEW_FAIL || error === REVIEW_BLOCK)
          ? validateWorkflowAgentResult(resultFormat, effectiveText) : undefined;
        const history = attempts.get(activation.id);
        const current = history?.at(-1);
        const checkExecution = checks.get(activation.id);
        const status = checkExecution?.status === 'queued' ? (overview.desiredState === 'paused' ? 'paused' : 'queued') : activation.status;
        const browser = browserNodes.has(activation.nodeId);
        const waitingForBrowser = browser && status === 'queued' && conversationId !== null &&
          !this.browserReady({ projectId: overview.projectId, conversationId });
        if (current && (status === 'failed' || status === 'interrupted')) {
          current.status = status;
          if (error) current.error = error;
        }
        const projectActions = JSON.parse(actions) as NonNullable<WorkflowActivation['projectActions']>;
        if (status === 'interrupted') {
          // A worker lost during a mutation cannot provide a closing tool event.
          for (const action of projectActions) if (action.status === 'running') action.status = 'unknown';
        }
        return { ...activation, status, ...(projectActions.length ? { projectActions } : {}),
          ...(turnId && conversationId ? { turnId, conversationId } : {}), ...(text ? { text } : {}),
          ...(browser ? { browser: true as const } : {}), ...(waitingForBrowser ? { waitingForBrowser: true as const } : {}),
          ...(error ? { error } : {}), ...(branch ? { branch } : {}), ...(resultFormat ? { resultFormat } : {}),
          ...(visitNumber > 1 ? { visitNumber } : {}),
          ...(validated?.ok && validated.result ? { result: validated.result } : {}),
          ...(correctedText !== null ? { correctedResult: correctedText } : {}),
          ...(recovering?.activationId === activation.id ? { resultRecovery: recovering.recovery } : {}),
          ...(supersededByReworkId ? { supersededByReworkId } : {}),
          ...(checkExecution ? { checkExecution } : {}),
          ...(history ? { attempts: history } : {}), ...(activation.id === retryableId ? { canRetry: true as const } : {}),
          ...(reworkable.has(activation.id) ? { canRework: true as const } : {}) };
    });
    const parallel = this.parallel.read(id);
    if (parallel) {
      const block = findWorkflowParallelBlock(parsedGraph);
      if (!block) throw new Error('Published workflow omitted the parallel block');
      parallelReceipts(projected, parallel, block);
    }
    return { ...summary(overview), input, maxActivations, activations: projected, approvals: approvals.map(approval),
      ...(pendingNodeId && formats.has(pendingNodeId) ? { nextNodeId: pendingNodeId } : {}),
      ...(rework ? { rework } : {}), ...(parallel ? { parallel: parallelView(parallel) } : {}),
      ...(partial ? { partialAcceptance: { activationId: partial.activationId, turnId: partial.turnId, evidenceHash: partial.evidenceHash, decidedAt: partial.createdAt } } : {}) };
  }

  attemptInput({ runId, activationId, turnId }: AttemptKey): WorkflowAttemptInput {
    const row = this.db.prepare(`SELECT t.message, t.dispatched, d.sources FROM workflow_activations n
      JOIN workflow_attempts a ON a.activation_id=n.id JOIN turns t ON t.id=a.turn_id
      LEFT JOIN workflow_turn_details d ON d.turn_id=t.id
      WHERE n.run_id=? AND n.id=? AND t.id=?`).get(runId, activationId, turnId);
    if (!row) throw new RequestError('Попытка не найдена в этом запуске.');
    const input: WorkflowAttemptInput = { kind: 'workflow_attempt_input', message: String(row.message), dispatched: !!row.dispatched };
    if (typeof row.sources !== 'string') return input;
    // Never infer a source from prompt text, the latest visit or the current editor graph.
    const source = this.db.prepare(`SELECT t.conversation_id AS conversationId, n.label, n.visit_no AS visit, a.number AS attempt,
      correction.corrected_text IS NOT NULL AS corrected, coalesce(correction.corrected_text, substr(t.text,t.workflow_output_start)) AS text
      FROM workflow_activations n JOIN workflow_attempts a ON a.activation_id=n.id JOIN turns t ON t.id=a.turn_id
      ${CORRECTED_RESULT} WHERE n.run_id=? AND t.id=?`);
    input.sources = (JSON.parse(row.sources) as SourceRef[]).map(ref => {
      const match = source.get(runId, ref.turnId);
      if (!match) throw new RequestError('Источник задания недоступен.');
      return { kind: ref.kind, turnId: ref.turnId, conversationId: String(match.conversationId),
        label: String(match.label), visit: Number(match.visit), attempt: Number(match.attempt),
        corrected: !!match.corrected, text: String(match.text) };
    });
    return input;
  }

  attemptBaseline({ runId, activationId, turnId }: AttemptKey) {
    const row = this.db.prepare(`SELECT c.project_id AS projectId, d.baseline FROM workflow_activations n
      JOIN workflow_attempts a ON a.activation_id=n.id JOIN turns t ON t.id=a.turn_id
      JOIN conversations c ON c.id=t.conversation_id JOIN workflow_turn_details d ON d.turn_id=t.id
      WHERE n.run_id=? AND n.id=? AND t.id=? AND c.managed_workflow_run_id=n.run_id
        AND (n.status IN ('failed','cancelled','interrupted') OR t.status IN ('failed','cancelled','interrupted'))`)
      .get(runId, activationId, turnId);
    if (typeof row?.baseline !== 'string') throw new RequestError('Снимок файлов для этой попытки недоступен.');
    return { projectId: String(row.projectId), baseline: JSON.parse(row.baseline) as import('./workflow-file-review').WorkflowFileBaseline };
  }

  private attemptHistory(runId: string): Map<string, WorkflowAttempt[]> {
    const rows = this.db.prepare(`SELECT n.id AS activationId, a.number, t.id AS turnId, t.conversation_id AS conversationId, t.status, t.error,
        d.started_ms AS started, d.finished_ms AS finished, json_extract(t.activity,'$.usage') AS counters,
        d.baseline IS NOT NULL AS hasBaseline, d.capture_failed AS captureFailed
      FROM workflow_activations n JOIN workflow_attempts a ON a.activation_id = n.id JOIN turns t ON t.id = a.turn_id
      LEFT JOIN workflow_turn_details d ON d.turn_id = t.id
      WHERE n.run_id = ? ORDER BY n.rowid, a.number`).all(runId) as unknown as AttemptRow[];
    const history = new Map<string, WorkflowAttempt[]>();
    for (const { activationId, error, started, finished, counters, hasBaseline, captureFailed, ...attempt } of rows) {
      const projected: WorkflowAttempt = { ...attempt, ...(error ? { error } : {}) };
      if (started !== null) projected.startedAtMs = started;
      if (finished !== null) projected.finishedAtMs = finished;
      if (hasBaseline || captureFailed) projected.fileReview = hasBaseline ? 'available' : 'unavailable';
      if (counters) {
        const { input, output, cacheRead, cacheWrite } = JSON.parse(counters);
        if ([input, output, cacheRead, cacheWrite].every(n => Number.isSafeInteger(n) && n >= 0)) {
          projected.usage = { input, output, cacheRead, cacheWrite };
        }
      }
      const existing = history.get(activationId);
      if (existing) existing.push(projected);
      else history.set(activationId, [projected]);
    }
    return history;
  }

  private retryCandidate(runId: string): RetryCandidate | undefined {
    return this.db.prepare(`SELECT n.id AS activationId, n.node_id AS nodeId, a.number, r.project_id AS projectId,
      r.revision_id AS revisionId, r.input FROM workflow_runs r
      JOIN workflow_activations n ON n.run_id = r.id
      JOIN workflow_attempts a ON a.activation_id = n.id AND ${LATEST_ATTEMPT}
      JOIN turns t ON t.id = a.turn_id JOIN conversations c ON c.id = t.conversation_id
      WHERE r.id = ? AND r.status = 'failed' AND r.desired_state IN ('running','paused')
        AND NOT ${PARTIAL_RESULT}
        AND NOT ${PARALLEL_STARTED} AND n.parallel_lane IS NULL
        AND n.superseded_by_rework_id IS NULL
        AND n.rowid = (SELECT max(last.rowid) FROM workflow_activations last WHERE last.run_id = r.id AND last.superseded_by_rework_id IS NULL)
        AND n.kind = 'agent' AND n.status = 'failed' AND t.status = 'failed' AND c.runtime_fence IS NULL
        AND NOT (t.dispatched = 1 AND EXISTS (SELECT 1 FROM agent_revisions rev, json_each(rev.settings, '$.piTools') tool
          WHERE rev.id = c.agent_revision_id AND tool.value IN ('edit','write','powershell')))
        AND NOT EXISTS (SELECT 1 FROM turns extra WHERE extra.target_turn_id = t.id AND extra.input_mode = 'steer')
        AND NOT EXISTS (SELECT 1 FROM browser_actions b WHERE b.turn_id=t.id AND b.state IN ('unknown','applied','dispatched'))
        AND NOT EXISTS (SELECT 1 FROM mcp_invocations m WHERE m.turn_id=t.id AND m.status IN ('dispatched','returned','unknown'))`).get(runId) as RetryCandidate | undefined;
  }

  resolveResult(request: ResolveRequest): void {
    const { runId, activationId, expectedTurnId: turnId, expectedVersion, requestId, evidenceHash } = request;
    const scope = { runId, activationId, turnId, expectedVersion, requestId, evidenceHash };
    const command: WorkflowResultResolutionCommand = request.type === 'workflow.activation.correctResult'
      ? { ...scope, kind: 'correct', text: request.body } : { ...scope, kind: 'accept_partial' };
    this.transaction(() => {
      if (this.results.replay(command)) return;
      this.verifyRunGraph(runId);
      const current = this.resultRecoveryCandidate(runId);
      if (!current || current.activationId !== activationId || current.recovery.turnId !== turnId ||
          current.version !== expectedVersion || current.recovery.evidenceHash !== evidenceHash) {
        throw new RequestError('Результат шага изменился или больше недоступен.');
      }
      if (command.kind === 'correct') {
        if (current.recovery.kind !== 'invalid_format') throw new RequestError('Исправление формата для этого результата недоступно.');
        const validation = validateWorkflowAgentResult(current.format, command.text);
        if (!validation.ok) throw new RequestError(validation.error);
        this.results.append(command);
        const error = resultError(current.node, command.text);
        if (error) this.finishAgent(runId, activationId, 'failed', error);
        else this.acceptAgentResult(runId, current.graph, current.node, activationId, command.text);
      } else {
        if (current.recovery.kind !== 'review_fail') throw new RequestError('Частичное принятие доступно для проверенного вердикта FAIL.');
        this.results.append(command);
      }
      this.db.prepare('UPDATE workflow_runs SET control_version = control_version + 1, updated_at = ? WHERE id = ?')
        .run(new Date().toISOString(), runId);
    });
  }

  private resultRecoveryCandidate(runId: string) {
    const row = this.db.prepare(`SELECT n.id AS activationId, n.node_id AS nodeId, t.id AS turnId, n.error,
      r.control_version AS version, w.graph, coalesce(correction.corrected_text, substr(t.text, t.workflow_output_start)) AS text
      FROM workflow_runs r JOIN workflow_revisions w ON w.id = r.revision_id JOIN workflow_activations n ON n.run_id = r.id
      JOIN workflow_attempts a ON a.activation_id = n.id AND ${LATEST_ATTEMPT}
      JOIN turns t ON t.id = a.turn_id JOIN conversations c ON c.id = t.conversation_id
      ${CORRECTED_RESULT}
      WHERE r.id = ? AND r.status = 'failed' AND r.desired_state IN ('running','paused') AND r.node_id IS NULL AND NOT ${PARTIAL_RESULT}
        AND NOT ${PARALLEL_STARTED} AND n.parallel_lane IS NULL
        AND n.superseded_by_rework_id IS NULL AND n.kind = 'agent' AND n.status = 'failed' AND n.error = r.error
        AND t.status = 'succeeded' AND c.runtime_fence IS NULL AND c.managed_workflow_run_id = r.id
        AND n.rowid = (SELECT max(last.rowid) FROM workflow_activations last WHERE last.run_id = r.id AND last.superseded_by_rework_id IS NULL)`)
      .get(runId) as { activationId: string; nodeId: string; turnId: string; error: string; version: number; graph: string; text: string } | undefined;
    if (!row) return;
    const graph = JSON.parse(row.graph) as WorkflowGraph;
    const node = graph.nodes.find(item => item.id === row.nodeId);
    if (!node || (node.resultFormat !== 'json' && node.resultFormat !== 'verdict')) return;
    const format = node.resultFormat;
    const validation = validateWorkflowAgentResult(format, row.text);
    const kind = !validation.ok && validation.error === row.error ? 'invalid_format'
      : node.reviewPolicy === 'require_pass' && row.error === REVIEW_FAIL && validation.ok && validation.result?.format === 'verdict' &&
        validation.result.value.verdict === 'FAIL' ? 'review_fail' : undefined;
    if (!kind) return;
    const recovery: ResultRecovery = { kind, turnId: row.turnId,
      evidenceHash: workflowResultEvidenceHash({ runId, activationId: row.activationId, turnId: row.turnId }, format, row.text) };
    return { activationId: row.activationId, version: row.version, format, graph, node, recovery };
  }

  pendingApprovals(projectId?: string): WorkflowApproval[] {
    const rows = this.db.prepare(`SELECT ${APPROVAL_COLUMNS} FROM ${APPROVAL_SOURCE}
      WHERE a.status = 'pending' AND a.expired_at IS NULL AND n.superseded_by_rework_id IS NULL
        ${projectId === undefined ? '' : 'AND r.project_id = ?'} ORDER BY a.rowid`)
      .all(...(projectId === undefined ? [] : [projectId])) as unknown as ApprovalRow[];
    return rows.map(approval);
  }

  decide({ approvalId, expectedVersion, requestId, evidenceHash, decision }: DecideRequest): string {
    return this.transaction(() => {
      const row = this.db.prepare(`SELECT ${APPROVAL_COLUMNS}, a.decision_request_id AS requestId, r.status AS runStatus,
        r.desired_state AS desiredState, w.graph
        FROM ${APPROVAL_SOURCE} JOIN workflow_revisions w ON w.id = r.revision_id WHERE a.id = ?`)
        .get(approvalId) as (ApprovalRow & { requestId: string | null; runStatus: StoredRunStatus; desiredState: WorkflowRunDesiredState; graph: string }) | undefined;
      if (!row) throw new RequestError('Запрос подтверждения не найден.');
      const status = decision === 'approve' ? 'approved' : 'rejected';
      if (row.requestId === requestId && row.version === expectedVersion + 1 && row.status === status && row.evidenceHash === evidenceHash) return row.runId;
      if (row.status !== 'pending' || row.version !== expectedVersion || row.evidenceHash !== evidenceHash ||
          row.runStatus !== 'waiting_approval' || row.desiredState === 'cancelled' || row.supersededByReworkId !== null) {
        throw new RequestError('Запрос подтверждения изменился. Обновите список.');
      }
      this.verifyRunGraph(row.runId);
      const graph = JSON.parse(row.graph) as WorkflowGraph;
      this.db.prepare('UPDATE workflow_approvals SET status = ?, version = version + 1, decision_request_id = ? WHERE id = ?')
        .run(status, requestId, approvalId);
      this.activationState(row.activationId, 'succeeded');
      this.runState(row.runId, 'queued', branchTarget(graph, row.nodeId, decision));
      return row.runId;
    });
  }

  notice(id:string):import('../contracts/notices').WorkspaceNotice|undefined{
    const row=this.db.prepare(`SELECT project_id,status,updated_at,
        (SELECT id FROM workflow_approvals WHERE run_id=r.id AND status='pending' AND expired_at IS NULL ORDER BY rowid DESC LIMIT 1) approval
      FROM workflow_runs r WHERE id=? AND status IN ('waiting_approval','succeeded','failed','interrupted','accepted_partial')`).get(id);
    if(!row||row.status==='waiting_approval'&&!row.approval)return;
    return {scope:'run',projectId:String(row.project_id),targetId:id,eventId:String(row.approval??(id+':'+row.status+':'+row.updated_at)),
      kind:row.status==='waiting_approval'?'questions':row.status==='succeeded'?'completed':'issues'};
  }

  runnable(): string[] {
    return this.db.prepare(`SELECT id FROM workflow_runs WHERE ${RUNNABLE}
      ORDER BY status = 'running' DESC, updated_at, rowid`).all().map(row => String(row.id));
  }

  hasScheduledWork(): boolean {
    return this.db.prepare(`SELECT 1 FROM workflow_runs WHERE ${RUNNABLE} LIMIT 1`).get() !== undefined;
  }

  setBrowserScope(scope: BrowserInputScope | undefined): boolean {
    if (this.browserScope?.projectId === scope?.projectId && this.browserScope?.conversationId === scope?.conversationId) return false;
    this.browserScope = scope;
    return true;
  }

  browserReady({ projectId, conversationId }: BrowserInputScope): boolean {
    return this.browserScope?.projectId === projectId && this.browserScope.conversationId === conversationId;
  }

  forTurn(turnId: string): WorkflowTurn | undefined {
    const row = this.db.prepare(`SELECT n.run_id AS runId, n.node_id AS nodeId, r.project_id AS projectId,
      t.conversation_id AS conversationId, w.graph FROM workflow_attempts a
      JOIN workflow_activations n ON n.id = a.activation_id JOIN turns t ON t.id = a.turn_id
      JOIN workflow_runs r ON r.id = n.run_id JOIN workflow_revisions w ON w.id = r.revision_id
      WHERE a.turn_id = ? AND n.superseded_by_rework_id IS NULL`).get(turnId) as (BrowserInputScope & {
        runId: string; nodeId: string; graph: string;
      }) | undefined;
    if (!row) return;
    const graph = JSON.parse(row.graph) as WorkflowGraph;
    const browser = graph.nodes.some(node => node.id === row.nodeId && node.browser);
    return { runId: row.runId, ...(browser ? { browserScope: { projectId: row.projectId, conversationId: row.conversationId } } : {}) };
  }

  worktreeLease(projectId: string): string | undefined {
    return this.parallel.lease(projectId);
  }

  parallelWorktreeForTurn(turnId: string): { projectId: string; baseOid: string } | undefined {
    return this.parallel.forTurn(turnId);
  }

  advance(id: string, isActive: (conversationId: string) => boolean,
    capacity: CheckCapacity = { available: false, active: () => false }): Advance | undefined {
    return this.transaction(() => {
      const run = this.db.prepare(`SELECT r.project_id AS projectId, r.revision_id AS revisionId, r.status, r.input,
        r.max_activations AS maxActivations, r.node_id AS nodeId, r.desired_state AS desiredState, w.graph,w.graph_hash AS graphHash
        FROM workflow_runs r JOIN workflow_revisions w ON w.id = r.revision_id
        WHERE r.id = ?`).get(id) as RunProgress | undefined;
      if (!run || (run.status !== 'queued' && run.status !== 'running')) return;
      if (run.status === 'queued' && run.desiredState === 'paused') return;
      if(!run.nodeId||digest(run.graph)!==run.graphHash)return this.quarantine(id,run.projectId);
      const graph:unknown=JSON.parse(run.graph);
      if(!isWorkflowGraph(graph)||!supportsWorkflowRunGraph(graph)||!graph.nodes.some(n=>n.id===run.nodeId))
        return this.quarantine(id,run.projectId);
      const indexed=new Map(graph.nodes.map(node=>[node.id,node]));
      let nodeId: string = run.nodeId;
      let count = Number(this.db.prepare('SELECT count(*) AS total FROM workflow_activations WHERE run_id = ? AND superseded_by_rework_id IS NULL')
        .get(id)?.total);
      while (true) {
        const node = indexed.get(nodeId);
        if(!node)return this.quarantine(id,run.projectId);
        if (node.kind === 'fanout') {
          const block = findWorkflowParallelBlock(graph);
          if (!block) throw new Error('Published workflow omitted the parallel block');
          // Previously assigned worktrees keep their leases and restart semantics.
          if (this.parallel.read(id)) return this.advanceParallel(id, run, block, count, isActive);
          nodeId = block.agents[0].id;
          this.runState(id, 'queued', nodeId);
          continue;
        }
        if (node.kind === 'join') throw new Error('The workflow join is reached through its parallel block');
        if (node.kind === 'agent') {
          const current = this.db.prepare(`SELECT id, parked FROM workflow_activations
            WHERE run_id = ? AND node_id = ? AND status = 'running' AND superseded_by_rework_id IS NULL`)
            .get(id, node.id) as ActiveAgent | undefined;
          if (current) return this.advanceAgent(id, graph, node, current, run, isActive);
        }
        const executable = node.kind === 'check' && node.executableCheck !== undefined;
        if (executable) {
          const current = this.db.prepare(`SELECT id FROM workflow_activations
            WHERE run_id = ? AND node_id = ? AND status = 'running' AND superseded_by_rework_id IS NULL`).get(id, node.id)?.id;
          if (typeof current === 'string') return this.advanceCheck(id, graph, node, current, run.desiredState, capacity);
        }
        if (run.desiredState === 'cancelled') {
          this.runState(id, 'cancelled', null);
          return;
        }
        if (count >= run.maxActivations) {
          this.runState(id, 'failed', null, 'Исчерпан лимит шагов схемы.');
          return;
        }
        const visits = this.db.prepare(`SELECT max(visit_no) AS latest, count(*) FILTER (WHERE superseded_by_rework_id IS NULL) AS active
          FROM workflow_activations WHERE run_id = ? AND node_id = ?`).get(id, node.id);
        const visitNumber = Number(visits?.latest ?? 0) + 1;
        if (node.maxVisits !== undefined && Number(visits?.active ?? 0) >= node.maxVisits) {
          this.runState(id, 'failed', null, `Узел «${node.label}» достиг лимита посещений (${node.maxVisits}).`);
          return;
        }
        if (node.kind === 'agent' && !node.browser && this.agentSlotTaken()) return;
        if (executable && !capacity.available) return;
        count++;
        const activationId = randomUUID();
        const status = node.kind === 'agent' || executable ? 'running' : node.kind === 'approval' ? 'waiting_approval' : 'succeeded';
        this.db.prepare(`INSERT INTO workflow_activations (id, run_id, node_id, visit_no, label, kind, status, parked)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(activationId, id, node.id, visitNumber, node.label, node.kind, status, node.browser ? 1 : 0);
        if (executable) {
          this.checks.reserve(activationId, id, node.id);
          return this.advanceCheck(id, graph, node, activationId, run.desiredState, capacity);
        }
        switch (node.kind) {
          case 'start':
            nodeId = branchTarget(graph, node.id, 'next');
            this.runState(id, 'queued', nodeId);
            break;
          case 'end':
            if (this.parallel.read(id)?.status === 'pending') {
              this.activationState(activationId, 'failed');
              this.runState(id, 'failed', null, 'Запуск схемы не достиг объединения веток.');
            } else this.runState(id, 'succeeded', null);
            return;
          case 'approval':
            this.createApproval(id, run, graph, node, activationId);
            this.runState(id, 'waiting_approval', node.id);
            return;
          case 'agent': {
            this.db.prepare(`UPDATE workflow_run_controls SET instructed_activation = ?
              WHERE run_id = ? AND instructed_activation IS NULL AND json_extract(instruction, '$.nodeId') = ?`)
              .run(activationId, id, node.id);
            const event = this.enqueueStep({ runId: id, projectId: run.projectId, requestId: activationId, node, input: run.input,
              instruction: this.instruction(id, activationId),
              ...this.stepContext(id, graph, node) });
            this.db.prepare('INSERT INTO workflow_attempts (activation_id, number, turn_id) VALUES (?, 1, ?)').run(activationId, event.turn.id);
            if (node.browser) {
              this.runState(id, 'queued', node.id);
              return { event };
            }
            this.runState(id, 'running', node.id);
            return { conversationId: event.turn.conversationId, event };
          }
          case 'condition':
          case 'check': {
            const branch = this.evaluatePredicate(id, run.input, node);
            if (!branch) {
              const error = 'Выбранный результат агента недоступен в этом запуске.';
              this.activationState(activationId, 'failed', error);
              this.runState(id, 'failed', null, error);
              return;
            }
            this.db.prepare('UPDATE workflow_activations SET branch = ? WHERE id = ?').run(branch, activationId);
            nodeId = branchTarget(graph, node.id, branch);
            this.runState(id, 'queued', nodeId);
            break;
          }
        }
      }
    });
  }

  private instruction(runId: string, activationId: string): string | undefined {
    return this.db.prepare(`SELECT json_extract(instruction, '$.text') AS note FROM workflow_run_controls
      WHERE run_id = ? AND instructed_activation = ?`).get(runId, activationId)?.note as string | undefined;
  }

  dispatchCheck(check: WorkflowCheckReservation): boolean {
    return this.transaction(() => {
      try{this.verifyRunGraph(check.runId);}catch(error){if(error instanceof RequestError)return false;throw error;}
      return this.checks.dispatch(check);
    });
  }

  finishCheck(reservation: WorkflowCheckReservation, outcome: WorkflowCheckOutcome): void {
    const execution = checkOutcome(outcome);
    this.transaction(() => {
      const { runId, nodeId, activationId } = reservation;
      const row = this.db.prepare(`SELECT r.desired_state AS desiredState, w.graph FROM workflow_runs r
        JOIN workflow_revisions w ON w.id = r.revision_id WHERE r.id = ? AND r.node_id = ? AND r.status = 'running'`)
        .get(runId, nodeId) as { desiredState: WorkflowRunDesiredState; graph: string } | undefined;
      if (!row) return;
      try{this.verifyRunGraph(runId);}catch(error){if(error instanceof RequestError)return;throw error;}
      const graph = JSON.parse(row.graph) as WorkflowGraph;
      const node = graph.nodes.find(item => item.id === nodeId);
      if (!node?.executableCheck) throw new Error('Published workflow omitted the dispatched executable check');
      this.recordCheck(runId, graph, node, activationId, row.desiredState, 'dispatched', execution);
    });
  }

  private advanceCheck(runId: string, graph: WorkflowGraph, node: WorkflowNode, activationId: string,
    desiredState: WorkflowRunDesiredState, capacity: CheckCapacity): Advance | undefined {
    if (capacity.active(activationId)) return desiredState === 'cancelled' ? { cancelCheck: activationId } : undefined;
    const status = this.checks.status(activationId);
    if (status === 'dispatched') {
      this.recordCheck(runId, graph, node, activationId, desiredState, 'dispatched', { status: 'unknown', reason: 'runner-unconfirmed' });
      return;
    }
    if (status !== 'queued') throw new Error('Missing active executable check journal');
    if (desiredState === 'cancelled') {
      this.recordCheck(runId, graph, node, activationId, desiredState, 'queued', { status: 'cancelled' });
      return;
    }
    if (desiredState === 'paused') {
      this.runState(runId, 'queued', node.id);
      return;
    }
    if (!capacity.available) return;
    const check = this.checks.reservation(activationId);
    if (!check) {
      this.recordCheck(runId, graph, node, activationId, desiredState, 'queued', { status: 'block', reason: 'approval-invalid' });
      return { reschedule: true };
    }
    this.runState(runId, 'running', node.id);
    return { check };
  }

  private recordCheck(runId: string, graph: WorkflowGraph, node: WorkflowNode, activationId: string, desiredState: WorkflowRunDesiredState,
    expected: 'queued' | 'dispatched', execution: FinalCheck): void {
    if (!this.checks.finish(activationId, expected, execution)) return;
    if (execution.status === 'unknown') {
      this.activationState(activationId, 'interrupted', CHECK_UNKNOWN_MESSAGE);
      this.runState(runId, 'interrupted', null, CHECK_UNKNOWN_MESSAGE);
      return;
    }
    if (execution.status === 'cancelled') {
      this.activationState(activationId, 'cancelled');
      this.runState(runId, 'cancelled', null);
      return;
    }
    this.activationState(activationId, 'succeeded');
    this.db.prepare('UPDATE workflow_activations SET branch = ? WHERE id = ?').run(execution.status, activationId);
    if (desiredState === 'cancelled') this.runState(runId, 'cancelled', null);
    else this.runState(runId, 'queued', branchTarget(graph, node.id, execution.status));
  }

  private advanceAgent(id: string, graph: WorkflowGraph, node: WorkflowNode, { id: activationId, parked }: ActiveAgent,
    { desiredState, projectId }: RunProgress, isActive: (conversationId: string) => boolean): Advance | undefined {
    const turn = this.db.prepare(`SELECT t.id, t.conversation_id AS conversationId, t.status, t.error, substr(t.text, t.workflow_output_start) AS text, c.runtime_fence AS fence
      FROM workflow_attempts a JOIN turns t ON t.id = a.turn_id JOIN conversations c ON c.id = t.conversation_id
      WHERE a.activation_id = ? ORDER BY a.number DESC LIMIT 1`).get(activationId) as AgentTurnRow | undefined;
    if (!turn) throw new Error('Missing workflow turn');
    if (isActive(turn.conversationId)) {
      if (desiredState === 'cancelled' && turn.status === 'running' && !turn.fence) return this.cancelTurn(turn);
      return;
    }
    if (turn.fence) {
      this.finishAgent(id, activationId, 'interrupted', 'Остановка процесса Pi не подтверждена.');
      return;
    }
    switch (turn.status) {
      case 'queued': {
        if (desiredState === 'cancelled') return this.cancelTurn(turn);
        const needsBrowser = node.browser && !this.browserReady({ projectId, conversationId: turn.conversationId });
        if (desiredState === 'paused' || needsBrowser) {
          if (parked) return;
          this.db.prepare('UPDATE workflow_activations SET parked = 1 WHERE id = ?').run(activationId);
          this.runState(id, 'queued', node.id);
          return { reschedule: true };
        }
        if (parked) {
          if (this.agentSlotTaken()) return;
          this.db.prepare('UPDATE workflow_activations SET parked = 0 WHERE id = ?').run(activationId);
          this.runState(id, 'running', node.id);
        }
        return { conversationId: turn.conversationId };
      }
      case 'running':
      case 'cancelling': return;
    }
    if (turn.status === 'succeeded') {
      const error = resultError(node, turn.text);
      if (error) {
        this.activationState(activationId, 'failed', error);
        this.runState(id, desiredState === 'cancelled' ? 'cancelled' : 'failed', null, error);
        return;
      }
    }
    if (desiredState === 'cancelled' && turn.status !== 'interrupted') {
      // The completed step retains its own outcome even when cancellation stops the run before the next node.
      this.activationState(activationId, turn.status, turn.error);
      this.runState(id, 'cancelled', null);
      return;
    }
    if (turn.status !== 'succeeded') {
      this.finishAgent(id, activationId, turn.status, turn.error);
      return;
    }
    this.acceptAgentResult(id, graph, node, activationId, turn.text);
    return { reschedule: true };
  }

  private acceptAgentResult(runId: string, graph: WorkflowGraph, node: WorkflowNode, activationId: string, text: string): void {
    let target = branchTarget(graph, node.id, 'next');
    // Only ordinary single-project steps reach this path. A legacy pair runs in
    // declaration order, with the original input and a separate chat per step.
    if (graph.nodes.some(step => step.id === target && step.kind === 'join')) {
      const pair = findWorkflowParallelBlock(graph);
      if (!pair) throw new Error('Invalid published workflow pair');
      target = node.id === pair.agents[0].id ? pair.agents[1].id : pair.end.id;
    }
    if (node.reviewRetry) {
      const validation = validateWorkflowAgentResult('verdict', text);
      if (node.reviewRetry.shared && validation.ok && validation.result?.format === 'verdict' && validation.result.value.verdict === 'BLOCK') {
        this.activationState(activationId,'failed',REVIEW_BLOCK);
        this.runState(runId,'failed',null,REVIEW_BLOCK);
        return;
      }
      if (validation.ok && validation.result?.format === 'verdict' && validation.result.value.verdict === 'FAIL') {
        const round = this.reviewRound(runId, node.reviewRetry, this.reviewProgress(runId, graph).get(node.id));
        if (round < node.reviewRetry.maxAttempts) target = node.reviewRetry.reworkNodeId;
        else if (node.reviewRetry.shared) {
          this.activationState(activationId, 'succeeded');
          this.runState(runId, 'failed', null, 'Лимит попыток исчерпан');
          return;
        }
      }
    }
    this.activationState(activationId, 'succeeded');
    this.runState(runId, 'queued', target);
  }

  private advanceParallel(id: string, run: RunProgress, block: WorkflowParallelBlock, count: number,
    isActive: (conversationId: string) => boolean): Advance | undefined {
    const parallel = this.parallel.read(id, true);
    if (!parallel) throw new Error('Workflow pair omitted its assignments');
    const cancelling = run.desiredState === 'cancelled';
    const pausing = run.desiredState === 'paused';
    if (parallel.status === 'pending') {
      if (cancelling) {
        this.runState(id, 'cancelled', null);
        return;
      }
      if (count + 5 > run.maxActivations) {
        this.runState(id, 'failed', null, 'Исчерпан лимит шагов схемы.');
        return;
      }
      if (this.agentSlotTaken()) return;
      this.parallel.reserve(id);
      const events = parallel.lanes.map(lane => {
        const node = block.agents[lane.lane - 1];
        const activationId = randomUUID();
        this.db.prepare(`INSERT INTO workflow_activations (id, run_id, node_id, visit_no, label, kind, status, parallel_lane)
          VALUES (?, ?, ?, 1, ?, 'agent', 'running', ?)`).run(activationId, id, node.id, node.label, lane.lane);
        const event = this.enqueueStep({ runId: id, projectId: lane.projectId, requestId: activationId, node, input: run.input });
        this.db.prepare('INSERT INTO workflow_attempts (activation_id, number, turn_id) VALUES (?, 1, ?)').run(activationId, event.turn.id);
        this.parallel.link(id, lane, activationId);
        return event;
      });
      this.runState(id, 'running', block.fanout.id);
      return { parallel: { events, conversationIds: events.map(event => event.turn.conversationId), cancelTurns: [] } };
    }

    const lanes = parallel.lanes.map(linkedLane);
    const activeConversations = new Set(lanes.filter(lane => isActive(lane.conversationId)).map(lane => lane.conversationId));
    const outcomes: LaneOutcome[] = [];
    const queued: LinkedLane[] = [];
    const actions: ParallelActions = { events: [], conversationIds: [], cancelTurns: [] };
    const uncertain = lanes.some(lane => lane.status === 'interrupted' || lane.turnStatus === 'interrupted' ||
      lane.fence === 'blocked' || (lane.fence && !activeConversations.has(lane.conversationId)));
    let active = false;
    for (const lane of lanes) {
      const turn = { conversationId: lane.conversationId, turnId: lane.turnId };
      if (activeConversations.has(lane.conversationId)) {
        active = true;
        if (lane.turnStatus === 'running' && (cancelling || (uncertain && !lane.dispatched))) actions.cancelTurns.push(turn);
        continue;
      }
      const outcome = laneOutcome(lane, block.agents[lane.lane - 1]);
      if (outcome) {
        outcomes.push(outcome);
        if (lane.status === 'running') this.activationState(lane.activationId, outcome.status, outcome.error ?? null);
      } else if (lane.turnStatus === 'queued') {
        if (cancelling || uncertain) actions.cancelTurns.push(turn);
        else queued.push(lane);
      } else active = true;
    }

    if (outcomes.length === lanes.length) {
      const interrupted = outcomes.find(outcome => outcome.status === 'interrupted');
      const failed = outcomes.find(outcome => outcome.status === 'failed');
      if (interrupted) this.runState(id, 'interrupted', null, interrupted.error ?? 'Исход передачи задачи Pi неизвестен.');
      else if (cancelling) this.runState(id, 'cancelled', null);
      else if (failed) this.runState(id, 'failed', null, failed.error ?? 'Ветка схемы завершилась ошибкой.');
      else if (outcomes.some(outcome => outcome.status === 'cancelled')) this.runState(id, 'cancelled', null);
      else if (pausing) {
        this.runState(id, 'queued', block.fanout.id);
        return { reschedule: true };
      } else {
        this.parallel.join(id);
        this.runState(id, 'queued', block.end.id);
        return { reschedule: true };
      }
      return;
    }

    if (actions.cancelTurns.length) return { parallel: actions };
    if (pausing) {
      if (active) return;
      for (const lane of queued) this.db.prepare('UPDATE workflow_activations SET parked = 1 WHERE id = ?').run(lane.activationId);
      this.runState(id, 'queued', block.fanout.id);
      return { reschedule: true };
    }
    if (!queued.length) return;
    if (queued.some(lane => lane.parked)) {
      if (this.agentSlotTaken(id)) return;
      for (const lane of queued) this.db.prepare('UPDATE workflow_activations SET parked = 0 WHERE id = ?').run(lane.activationId);
      this.runState(id, 'running', block.fanout.id);
    }
    actions.conversationIds = queued.map(lane => lane.conversationId);
    return { parallel: actions };
  }

  private agentSlotTaken(exceptRun: string | null = null): boolean {
    return this.db.prepare(`SELECT 1 FROM workflow_activations
      WHERE kind = 'agent' AND status = 'running' AND parked = 0 AND superseded_by_rework_id IS NULL
      AND (? IS NULL OR run_id <> ?) LIMIT 1`).get(exceptRun, exceptRun) !== undefined;
  }

  private cancelTurn(turn: AgentTurnRow): Advance {
    return { cancelTurn: { conversationId: turn.conversationId, turnId: turn.id } };
  }

  private evaluatePredicate(runId: string, input: string, node: WorkflowNode): WorkflowPredicateBranch | undefined {
    const predicate = node.predicate;
    if (!predicate) return;
    let text: unknown = input;
    if (predicate.source.type === 'agent_output') {
      text = this.db.prepare(`SELECT coalesce(correction.corrected_text, substr(t.text, t.workflow_output_start)) AS text FROM workflow_activations n
        JOIN workflow_attempts a ON a.activation_id = n.id AND ${LATEST_ATTEMPT} JOIN turns t ON t.id = a.turn_id
        ${CORRECTED_RESULT}
        WHERE n.run_id = ? AND n.node_id = ? AND n.kind = 'agent' AND n.status = 'succeeded' AND t.status = 'succeeded'
          AND n.superseded_by_rework_id IS NULL
        ORDER BY n.visit_no DESC LIMIT 1`)
        .get(runId, predicate.source.nodeId)?.text;
    }
    if (typeof text !== 'string') return node.kind === 'check' ? 'block' : undefined;
    const matched = predicate.operator === 'equals' ? text === predicate.value : text.includes(predicate.value);
    return node.kind === 'condition' ? (matched ? 'yes' : 'no') : (matched ? 'pass' : 'fail');
  }

  private latestAgentOutput(runId: string, nodeId?: string): AcceptedAgentOutput | undefined {
    return this.db.prepare(`SELECT n.node_id AS nodeId, t.id AS turnId,
      coalesce(correction.corrected_text, substr(t.text, t.workflow_output_start)) AS text FROM workflow_activations n
      JOIN workflow_attempts a ON a.activation_id = n.id AND ${LATEST_ATTEMPT} JOIN turns t ON t.id = a.turn_id
      ${CORRECTED_RESULT}
      WHERE n.run_id = ? AND n.status = 'succeeded' AND t.status = 'succeeded' AND n.superseded_by_rework_id IS NULL
      AND (? IS NULL OR n.node_id = ?) ORDER BY n.rowid DESC LIMIT 1`)
      .get(runId, nodeId ?? null, nodeId ?? null) as AcceptedAgentOutput | undefined;
  }

  private reviewRound(runId: string, policy: NonNullable<WorkflowNode['reviewRetry']>, progress?: ReviewProgress) {
    if (!policy.shared) return progress?.round ?? 1;
    // Technical retries reuse an activation. Only a new visit creates a new draft.
    const row = this.db.prepare(`SELECT count(*) AS visits FROM workflow_activations
      WHERE run_id = ? AND node_id = ? AND superseded_by_rework_id IS NULL`).get(runId, policy.reworkNodeId) as {visits:number};
    return Math.max(1, row.visits);
  }

  private reviewProgress(runId: string, graph: WorkflowGraph): Map<string, ReviewProgress> {
    const policies = new Map(graph.nodes.flatMap(node => node.reviewRetry ? [[node.id, node.reviewRetry]] as const : []));
    const activations = this.db.prepare(`SELECT node_id AS nodeId, status FROM workflow_activations
      WHERE run_id = ? AND superseded_by_rework_id IS NULL ORDER BY rowid`).all(runId) as { nodeId: string; status: string }[];
    const progress = new Map<string, ReviewProgress>();
    for (const [index, activation] of activations.entries()) {
      const policy = policies.get(activation.nodeId);
      if (!policy || activation.status !== 'succeeded') continue;
      // The next persisted visit identifies a taken return, even after restart or manual retry of that visit.
      if (activations[index + 1]?.nodeId === policy.reworkNodeId) {
        progress.set(activation.nodeId, { round: (progress.get(activation.nodeId)?.round ?? 1) + 1, returnedAt: index });
      } else progress.delete(activation.nodeId);
    }
    return progress;
  }

  private stepContext(runId: string, graph: WorkflowGraph, node: WorkflowNode) {
    const review = this.reviewContext(runId, graph, node);
    if (review?.reviewContext.review && node.previousAgentOutput &&
      graph.nodes.some(n => n.reviewRetry?.shared && n.reviewRetry.reworkNodeId === node.id)) {
      const incoming = graph.edges.find(e => e.target === node.id);
      const previousOutput = incoming && this.latestAgentOutput(runId, incoming.source);
      if (!previousOutput) throw new RequestError('Нет исходных материалов для доработки.');
      return { ...review, previousOutput };
    }
    if (review || !node.previousAgentOutput) return review ?? {};
    // Every incoming edge must start at an agent. The latest accepted visit
    // follows the executed branch and includes any human correction.
    const previousOutput = this.latestAgentOutput(runId);
    if (!previousOutput || !graph.edges.some(e => e.target === node.id && e.source === previousOutput.nodeId)) {
      throw new RequestError(`Для шага «${node.label}» нет принятого результата предыдущего агента.`);
    }
    return { previousOutput };
  }

  private reviewContext(runId: string, graph: WorkflowGraph, node: WorkflowNode): { reviewContext: ReviewContext; sources: SourceRef[] } | undefined {
    const routes = graph.nodes.flatMap(reviewer => {
      const policy = reviewer.reviewRetry;
      if (!policy) return [];
      const path = workflowReviewPath(graph, reviewer.id, policy.reworkNodeId);
      const index = path.findIndex(step => step.id === node.id);
      return index < 0 ? [] : [{ reviewerId: reviewer.id, policy, path, index }];
    });
    if (!routes.length) return;
    const progress = this.reviewProgress(runId, graph);
    const returnedAt = (reviewerId: string) => progress.get(reviewerId)?.returnedAt ?? -1;
    routes.sort((a, b) => returnedAt(b.reviewerId) - returnedAt(a.reviewerId) ||
      (a.path.length - a.index) - (b.path.length - b.index));
    const [route] = routes;
    const returning = route.index === 0 && progress.has(route.reviewerId);
    const draftSource = returning ? reviewDraftSource(route.path, route.path.length - 1)
      : routes.map(item => reviewDraftSource(item.path, item.index)).find(Boolean);
    if (!draftSource) return;
    const draft = this.latestAgentOutput(runId, draftSource.id);
    if (!draft) return;
    const ownReview = routes.find(item => item.reviewerId === node.id) ?? route;
    const review = returning ? this.latestAgentOutput(runId, route.reviewerId) : undefined;
    const sources: SourceRef[] = [{ kind: 'draft', turnId: draft.turnId }];
    if (review) sources.push({ kind: 'review', turnId: review.turnId });
    return { sources, reviewContext: { round: this.reviewRound(runId, ownReview.policy, progress.get(ownReview.reviewerId)),
      maxAttempts: ownReview.policy.maxAttempts, draft: draft.text, ...(review ? { review: review.text } : {}) } };
  }

  private createApproval(runId: string, run: RunProgress, graph: WorkflowGraph, node: WorkflowNode, activationId: string): void {
    const result = this.latestAgentOutput(runId);
    const reviewer = result && graph.nodes.find(candidate => candidate.id === result.nodeId);
    const path = reviewer?.reviewRetry ? workflowReviewPath(graph, reviewer.id, reviewer.reviewRetry.reworkNodeId) : [];
    const draftSource = reviewDraftSource(path, path.length - 1);
    const draft = draftSource && this.latestAgentOutput(runId, draftSource.id);
    const evidence: WorkflowApprovalEvidence = result
      ? { kind: 'agent_text', text: draft ? `Текст для решения:\n${draft.text}\n\nВердикт редактора:\n${result.text}` : result.text,
        turnId: result.turnId } : { kind: 'run_input', text: run.input };
    const evidenceHash = digest(JSON.stringify({ revisionId: run.revisionId, runId, activationId, question: node.detail, evidence }));
    this.db.prepare(`INSERT INTO workflow_approvals (id, run_id, activation_id, question, evidence_hash, evidence, version, status)
      VALUES (?, ?, ?, ?, ?, ?, 1, 'pending')`).run(randomUUID(), runId, activationId, node.detail, evidenceHash, JSON.stringify(evidence));
  }

  private finishAgent(runId: string, activationId: string, status: 'failed' | 'cancelled' | 'interrupted', error: string | null): void {
    this.activationState(activationId, status, error);
    this.runState(runId, status, null, error);
  }

  private activationState(id: string, status: StoredActivationStatus, error: string | null = null): void {
    if (status === 'succeeded') {
      this.db.prepare(`UPDATE workflow_turn_details SET baseline=NULL, capture_failed=0 WHERE turn_id IN
        (SELECT turn_id FROM workflow_attempts WHERE activation_id = ? ORDER BY number DESC LIMIT 1)`).run(id);
    }
    this.db.prepare('UPDATE workflow_activations SET status = ?, error = ?, parked = 0 WHERE id = ?').run(status, error, id);
  }

  private runState(id: string, status: StoredRunStatus, nodeId: string | null, error: string | null = null): void {
    this.db.prepare('UPDATE workflow_runs SET status = ?, node_id = ?, error = ?, updated_at = ? WHERE id = ?')
      .run(status, nodeId, error, new Date().toISOString(), id);
    if (status === 'succeeded' || status === 'failed' || status === 'cancelled' || status === 'interrupted') this.parallel.finish(id, status);
  }
}
