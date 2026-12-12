import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { TurnStatus } from '../contracts';
import type { WorkflowActivation, WorkflowRunParallel } from '../contracts/workflow-run';
import type { WorkflowParallelBlock } from '../contracts/workflow';
import { RequestError } from './request-error';
import { MAX_WORKFLOW_RESULT_LENGTH } from './workflow-result';

export const WORKFLOW_PARALLEL_SCHEMA_VERSION = 25;

export function migrateWorkflowParallel(db: DatabaseSync): void {
  db.exec(`
    ALTER TABLE workflow_activations ADD COLUMN parallel_lane INTEGER
      CHECK (parallel_lane IS NULL OR (parallel_lane IN (1, 2) AND kind = 'agent'));
    DROP INDEX workflow_single_agent;
    CREATE UNIQUE INDEX workflow_single_agent ON workflow_activations ((1))
      WHERE kind = 'agent' AND status = 'running' AND parked = 0 AND parallel_lane IS NULL;
    CREATE UNIQUE INDEX workflow_parallel_active_lane ON workflow_activations(parallel_lane)
      WHERE kind = 'agent' AND status = 'running' AND parked = 0 AND parallel_lane IS NOT NULL;
    CREATE TABLE workflow_parallel_runs (
      run_id TEXT PRIMARY KEY NOT NULL REFERENCES workflow_runs(id),
      base_oid TEXT NOT NULL CHECK (length(base_oid) = 40 AND base_oid NOT GLOB '*[^0-9a-f]*'),
      fanout_node_id TEXT NOT NULL,
      join_node_id TEXT NOT NULL,
      fanout_activation_id TEXT UNIQUE,
      join_activation_id TEXT UNIQUE,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending','running','succeeded','failed','cancelled','interrupted')),
      CHECK ((join_activation_id IS NOT NULL) = (status = 'succeeded')),
      CHECK (join_activation_id IS NULL OR fanout_activation_id IS NOT NULL)
    );
    CREATE TABLE workflow_parallel_lanes (
      run_id TEXT NOT NULL REFERENCES workflow_parallel_runs(run_id),
      lane INTEGER NOT NULL CHECK (lane IN (1, 2)),
      node_id TEXT NOT NULL,
      project_id TEXT NOT NULL REFERENCES projects(id),
      activation_id TEXT UNIQUE REFERENCES workflow_activations(id),
      leased INTEGER NOT NULL DEFAULT 1 CHECK (leased IN (0, 1)),
      PRIMARY KEY (run_id, lane),
      UNIQUE (run_id, project_id),
      UNIQUE (run_id, node_id)
    );
    CREATE UNIQUE INDEX workflow_parallel_worktree_lease ON workflow_parallel_lanes(project_id) WHERE leased = 1;
    PRAGMA user_version = ${WORKFLOW_PARALLEL_SCHEMA_VERSION};
  `);
}

type ParallelStatus = WorkflowRunParallel['status'];
type ParallelTerminal = Exclude<ParallelStatus, 'pending' | 'running'>;
type LaneStatus = 'running' | ParallelTerminal;
export type ParallelLane = { lane: 1 | 2; nodeId: string; projectId: string; activationId: string | null;
  status: LaneStatus | null; parked: number | null; turnId: string | null; conversationId: string | null; turnStatus: TurnStatus | null;
  dispatched: number | null; error: string | null; turnError: string | null; text: string | null; fence: string | null };
export type ParallelRun = Omit<WorkflowRunParallel, 'lanes'> & { fanoutId: string | null; joinId: string | null;
  lanes: readonly [ParallelLane, ParallelLane] };

export class WorkflowParallel {
  constructor(private readonly db: DatabaseSync) {}

  create(runId: string, sourceId: string, block: WorkflowParallelBlock, projects: readonly [string, string]): void {
    const [first, second] = projects;
    if (!first || !second || first === second) throw new RequestError('Выберите две разные рабочие копии.');
    const ready = this.db.prepare(`SELECT project_id AS projectId, base_oid AS baseOid FROM project_worktrees
      WHERE status = 'ready' AND source_project_id = ? AND project_id IN (?, ?)`).all(sourceId, first, second);
    if (ready.length !== 2) throw new RequestError('Выберите две готовые рабочие копии исходного проекта.');
    const baseOid = String(ready[0].baseOid);
    if (ready[1].baseOid !== baseOid) throw new RequestError('Рабочие копии должны иметь одинаковый базовый коммит.');
    if (this.lease(first) || this.lease(second)) throw new RequestError('Одна из рабочих копий уже занята другим запуском.');
    this.db.prepare('INSERT INTO workflow_parallel_runs (run_id, base_oid, fanout_node_id, join_node_id) VALUES (?, ?, ?, ?)')
      .run(runId, baseOid, block.fanout.id, block.join.id);
    this.db.prepare(`INSERT INTO workflow_parallel_lanes (run_id, lane, node_id, project_id)
      VALUES (?, 1, ?, ?), (?, 2, ?, ?)`).run(runId, block.agents[0].id, first, runId, block.agents[1].id, second);
  }

  lease(projectId: string): string | undefined {
    const row = this.db.prepare('SELECT run_id AS runId FROM workflow_parallel_lanes WHERE project_id = ? AND leased = 1').get(projectId);
    return typeof row?.runId === 'string' ? row.runId : undefined;
  }

  forTurn(turnId: string): { projectId: string; baseOid: string } | undefined {
    return this.db.prepare(`SELECT l.project_id AS projectId, p.base_oid AS baseOid FROM workflow_parallel_lanes l
      JOIN workflow_parallel_runs p ON p.run_id = l.run_id JOIN workflow_attempts a ON a.activation_id = l.activation_id
      WHERE a.turn_id = ? AND l.leased = 1`).get(turnId) as { projectId: string; baseOid: string } | undefined;
  }

  read(runId: string, loadOutput = false): ParallelRun | undefined {
    const run = this.db.prepare(`SELECT base_oid AS baseOid, fanout_node_id AS fanoutNodeId, join_node_id AS joinNodeId, status,
      fanout_activation_id AS fanoutId, join_activation_id AS joinId FROM workflow_parallel_runs WHERE run_id = ?`)
      .get(runId) as Omit<ParallelRun, 'lanes'> | undefined;
    if (!run) return;
    const lanes = this.db.prepare(`SELECT l.lane, l.project_id AS projectId, l.node_id AS nodeId, l.activation_id AS activationId,
      n.status, n.error, n.parked, t.id AS turnId, t.conversation_id AS conversationId, t.status AS turnStatus, t.dispatched,
      t.error AS turnError, CASE WHEN ? AND t.status = 'succeeded' THEN substr(t.text, t.workflow_output_start, ?) END AS text,
      c.runtime_fence AS fence
      FROM workflow_parallel_lanes l
      LEFT JOIN workflow_activations n ON n.id = l.activation_id
      LEFT JOIN workflow_attempts a ON a.activation_id = n.id AND a.number = 1
      LEFT JOIN turns t ON t.id = a.turn_id LEFT JOIN conversations c ON c.id = t.conversation_id
      WHERE l.run_id = ? ORDER BY l.lane`).all(Number(loadOutput), MAX_WORKFLOW_RESULT_LENGTH + 1, runId) as unknown as ParallelLane[];
    if (lanes.length !== 2) throw new Error('Workflow pair omitted a lane');
    return { ...run, lanes: [lanes[0], lanes[1]] };
  }

  reserve(runId: string): void {
    this.db.prepare(`UPDATE workflow_parallel_runs SET status = 'running', fanout_activation_id = ?
      WHERE run_id = ? AND status = 'pending'`).run(randomUUID(), runId);
  }

  link(runId: string, lane: ParallelLane, activationId: string): void {
    this.db.prepare('UPDATE workflow_parallel_lanes SET activation_id = ? WHERE run_id = ? AND lane = ?')
      .run(activationId, runId, lane.lane);
  }

  join(runId: string): void {
    this.db.prepare(`UPDATE workflow_parallel_runs SET status = 'succeeded', join_activation_id = ?
      WHERE run_id = ? AND status = 'running' AND join_activation_id IS NULL`).run(randomUUID(), runId);
  }

  finish(runId: string, status: ParallelTerminal): void {
    if (status !== 'succeeded') {
      this.db.prepare(`UPDATE workflow_parallel_runs SET status = ? WHERE run_id = ? AND status IN ('pending', 'running')`)
        .run(status, runId);
    }
    this.db.prepare('UPDATE workflow_parallel_lanes SET leased = 0 WHERE run_id = ? AND leased = 1').run(runId);
  }
}

export function parallelView(run: ParallelRun): WorkflowRunParallel {
  const [first, second] = run.lanes;
  const laneView = ({ nodeId, projectId, activationId }: ParallelLane) =>
    ({ nodeId, projectId, ...(activationId ? { activationId } : {}) });
  return { fanoutNodeId: run.fanoutNodeId, joinNodeId: run.joinNodeId, status: run.status, baseOid: run.baseOid,
    lanes: [laneView(first), laneView(second)] };
}

export function parallelReceipts(activations: WorkflowActivation[], run: ParallelRun, block: WorkflowParallelBlock): void {
  if (!run.fanoutId) return;
  const first = activations.findIndex(step => step.id === run.lanes[0].activationId);
  const second = activations.findIndex(step => step.id === run.lanes[1].activationId);
  if (first < 0 || second < 0) throw new Error('Workflow pair omitted a lane activation');
  if (run.joinId) {
    const lanes = run.lanes.map(({ nodeId, projectId, activationId, turnId }) => ({ nodeId, projectId, activationId, turnId }));
    activations.splice(second + 1, 0, { id: run.joinId, nodeId: block.join.id, label: block.join.label,
      kind: 'join', status: 'succeeded', resultFormat: 'json', result: { format: 'json', value: { lanes } } });
  }
  activations.splice(first, 0, { id: run.fanoutId, nodeId: block.fanout.id, label: block.fanout.label, kind: 'fanout', status: 'succeeded' });
}
