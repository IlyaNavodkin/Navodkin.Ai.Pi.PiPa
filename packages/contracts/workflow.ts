export type NodeKind = 'start' | 'agent' | 'check' | 'condition' | 'approval' | 'fanout' | 'join' | 'end';
export type Branch = 'next' | 'yes' | 'no' | 'pass' | 'fail' | 'block' | 'approve' | 'reject' | 'lane_1' | 'lane_2';
export type ResultFormat = 'text' | 'json' | 'verdict';
export type WorkflowPredicateSource = { type: 'run_input' } | { type: 'agent_output'; nodeId: string };
export type WorkflowPredicateOperator = 'contains' | 'equals';
export type WorkflowPredicateBranch = 'yes' | 'no' | 'pass' | 'fail' | 'block';

export interface WorkflowPredicate {
  source: WorkflowPredicateSource;
  operator: WorkflowPredicateOperator;
  value: string;
}

export interface WorkflowExecutableCheck {
  executable: string;
  args: string[];
  timeoutMs: number;
}

export interface WorkflowReviewRetry {
  shared?: true;
  maxAttempts: number;
  reworkNodeId: string;
}

export const MAX_WORKFLOW_PREDICATE_VALUE_LENGTH = 512;
export const MAX_WORKFLOW_NODE_VISITS = 8;
export const MAX_WORKFLOW_EXECUTABLE_PATH_LENGTH = 1024;
export const MAX_WORKFLOW_CHECK_ARGUMENTS = 32;
export const MAX_WORKFLOW_CHECK_ARGUMENT_LENGTH = 1024;
export const MAX_WORKFLOW_CHECK_ARGUMENT_TEXT = 4096;
export const MAX_WORKFLOW_CHECK_TIMEOUT_MS = 120_000;
export const DEFAULT_WORKFLOW_CHECK_TIMEOUT_MS = 30_000;

export const WORKFLOW_OUTPUTS: Readonly<Record<NodeKind, readonly Branch[]>> = {
  start: ['next'], agent: ['next'], check: ['pass', 'fail', 'block'], condition: ['yes', 'no'],
  approval: ['approve', 'reject'], fanout: ['lane_1', 'lane_2'], join: ['next'], end: [],
};

export interface WorkflowNode {
  id: string;
  kind: NodeKind;
  label: string;
  position: { x: number; y: number };
  detail: string;
  agentRevisionId?: string;
  previousAgentOutput?: true;
  browser?: true;
  resultFormat?: ResultFormat;
  reviewPolicy?: 'require_pass';
  reviewRetry?: WorkflowReviewRetry;
  predicate?: WorkflowPredicate;
  executableCheck?: WorkflowExecutableCheck;
  maxVisits?: number;
}

export function canReceiveAgentOutput(graph: WorkflowGraph, nodeId: string): boolean {
  const incoming = graph.edges.filter(edge => edge.target === nodeId);
  return incoming.length > 0 && incoming.every(edge => graph.nodes.some(n => n.id === edge.source && n.kind === 'agent'));
}

export interface WorkflowEdge {
  id: string;
  source: string;
  target: string;
  branch: Branch;
}

export interface WorkflowGraph {
  name: string;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
}

export interface WorkflowParallelBlock {
  fanout: WorkflowNode;
  agents: readonly [WorkflowNode, WorkflowNode];
  join: WorkflowNode;
  end: WorkflowNode;
}

export interface WorkflowRevisionHeader {
  id: string;
  number: number;
  draftVersion: number;
  name: string;
}

export interface WorkflowRevision extends WorkflowRevisionHeader {
  workflowId: string;
  graph: WorkflowGraph;
}

export interface WorkflowDefinition {
  id: string;
  draftVersion: number;
  draft: WorkflowGraph;
  revisions: WorkflowRevisionHeader[];
}

export type WorkflowIssueCode = 'missing_name' | 'missing_start' | 'multiple_starts' | 'missing_end' |
  'duplicate_node_id' | 'duplicate_edge_id' | 'invalid_edge' | 'duplicate_branch' | 'cycle' |
  'missing_label' | 'unreachable' | 'no_end_path' | 'missing_agent_revision' | 'missing_detail' | 'missing_branch' |
  'missing_predicate' | 'invalid_predicate_source' | 'empty_contains_value' | 'invalid_executable_check' | 'invalid_parallel_block' |
  'invalid_review_retry' | 'invalid_workflow_browser' | 'missing_previous_agent';

export interface WorkflowIssue {
  code: WorkflowIssueCode;
  nodeId?: string;
  edgeId?: string;
  branch?: Branch;
}

const branches = new Set<string>(Object.values(WORKFLOW_OUTPUTS).flat());
const formats: ReadonlySet<string> = new Set<ResultFormat>(['text', 'json', 'verdict']);

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown, limit: number, nonempty = false): value is string {
  return typeof value === 'string' && value.length <= limit && !value.includes('\0') && (!nonempty || value.trim().length > 0);
}

function coordinate(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 1_000_000;
}

export function isWorkflowPredicate(value: unknown): value is WorkflowPredicate {
  return record(value) && (value.operator === 'contains' || value.operator === 'equals') &&
    text(value.value, MAX_WORKFLOW_PREDICATE_VALUE_LENGTH) && record(value.source) &&
    (value.source.type === 'run_input' || (value.source.type === 'agent_output' && text(value.source.nodeId, 128, true)));
}

export function isWorkflowExecutableCheck(value: unknown): value is WorkflowExecutableCheck {
  if (!record(value) || !text(value.executable, MAX_WORKFLOW_EXECUTABLE_PATH_LENGTH) ||
      !Array.isArray(value.args) || value.args.length > MAX_WORKFLOW_CHECK_ARGUMENTS ||
      typeof value.timeoutMs !== 'number' || !Number.isInteger(value.timeoutMs) ||
      value.timeoutMs < 1 || value.timeoutMs > MAX_WORKFLOW_CHECK_TIMEOUT_MS) return false;
  let length = 0;
  for (const argument of value.args) {
    if (!text(argument, MAX_WORKFLOW_CHECK_ARGUMENT_LENGTH)) return false;
    length += argument.length;
  }
  return length <= MAX_WORKFLOW_CHECK_ARGUMENT_TEXT;
}

export function isWorkflowExecutablePath(path: string): boolean {
  return /^[a-z]:[\\/][^<>:"|?*\u0000-\u001f]+\.exe$/i.test(path);
}

function isWorkflowReviewRetry(value: unknown): value is WorkflowReviewRetry {
  return record(value) && Object.keys(value).length === (value.shared === true ? 3 : 2) && Object.hasOwn(value, 'maxAttempts') && Object.hasOwn(value, 'reworkNodeId') &&
    typeof value.maxAttempts === 'number' && Number.isInteger(value.maxAttempts) && value.maxAttempts >= 2 &&
    value.maxAttempts <= MAX_WORKFLOW_NODE_VISITS && text(value.reworkNodeId, 128, true);
}

function isWorkflowNode(value: unknown): value is WorkflowNode {
  if (!record(value) || typeof value.kind !== 'string' || !Object.hasOwn(WORKFLOW_OUTPUTS, value.kind) ||
      !text(value.id, 128, true) || !text(value.label, 70) || !text(value.detail, 3000) ||
      !record(value.position) || !coordinate(value.position.x) || !coordinate(value.position.y)) return false;
  const { agentRevisionId, browser, resultFormat, predicate, executableCheck, maxVisits, reviewPolicy, reviewRetry } = value;
  if (browser !== undefined && (value.kind !== 'agent' || browser !== true)) return false;
  if (value.previousAgentOutput !== undefined && (value.kind !== 'agent' || value.previousAgentOutput !== true)) return false;
  if (maxVisits !== undefined && (value.kind === 'start' || value.kind === 'end' ||
    typeof maxVisits !== 'number' || !Number.isInteger(maxVisits) || maxVisits < 1 || maxVisits > MAX_WORKFLOW_NODE_VISITS)) return false;
  if (predicate !== undefined && ((value.kind !== 'check' && value.kind !== 'condition') || !isWorkflowPredicate(predicate))) return false;
  if (executableCheck !== undefined && (value.kind !== 'check' || predicate !== undefined || !isWorkflowExecutableCheck(executableCheck))) return false;
  if (reviewPolicy !== undefined && (reviewPolicy !== 'require_pass' || value.kind !== 'agent' || resultFormat !== 'verdict')) return false;
  if (reviewRetry !== undefined && (value.kind !== 'agent' || resultFormat !== 'verdict' || reviewPolicy !== undefined ||
    !isWorkflowReviewRetry(reviewRetry))) return false;
  return value.kind === 'agent'
    ? (agentRevisionId === undefined || text(agentRevisionId, 128, true)) &&
      (resultFormat === undefined || (typeof resultFormat === 'string' && formats.has(resultFormat)))
    : agentRevisionId === undefined && resultFormat === undefined;
}

function isWorkflowEdge(value: unknown): value is WorkflowEdge {
  return record(value) && text(value.id, 128, true) && text(value.source, 128, true) && text(value.target, 128, true) &&
    typeof value.branch === 'string' && branches.has(value.branch);
}

export function isWorkflowGraph(value: unknown): value is WorkflowGraph {
  return record(value) && text(value.name, 80) &&
    Array.isArray(value.nodes) && value.nodes.length <= 64 && Array.from(value.nodes).every(isWorkflowNode) &&
    Array.isArray(value.edges) && value.edges.length <= 192 && Array.from(value.edges).every(isWorkflowEdge);
}

export function findWorkflowParallelBlock(graph: WorkflowGraph): WorkflowParallelBlock | undefined {
  const fanouts = graph.nodes.filter(node => node.kind === 'fanout');
  const joins = graph.nodes.filter(node => node.kind === 'join');
  const ends = graph.nodes.filter(node => node.kind === 'end');
  if (fanouts.length !== 1 || joins.length !== 1 || ends.length !== 1) return;
  const [fanout] = fanouts;
  const [join] = joins;
  const [end] = ends;
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  if (nodes.size !== graph.nodes.length) return;

  const from = (nodeId: string) => graph.edges.filter(edge => edge.source === nodeId);
  const to = (nodeId: string) => graph.edges.filter(edge => edge.target === nodeId);
  const outputs = from(fanout.id);
  if (outputs.length !== 2) return;
  const first = nodes.get(outputs.find(edge => edge.branch === 'lane_1')?.target ?? '');
  const second = nodes.get(outputs.find(edge => edge.branch === 'lane_2')?.target ?? '');
  if (first?.kind !== 'agent' || second?.kind !== 'agent' || first.id === second.id) return;

  for (const agent of [first, second]) {
    const output = from(agent.id);
    if (to(agent.id).length !== 1 || output.length !== 1 || output[0].branch !== 'next' || output[0].target !== join.id) return;
  }
  if (to(join.id).length !== 2) return;
  const joined = from(join.id);
  if (joined.length !== 1 || joined[0].branch !== 'next' || joined[0].target !== end.id) return;
  if (to(end.id).length !== 1 || from(end.id).length) return;
  return { fanout, agents: [first, second], join, end };
}

function reachable(start: readonly string[], neighbors: (nodeId: string) => readonly string[]): Set<string> {
  const visited = new Set(start);
  const pending = [...start];
  while (pending.length) {
    const nodeId = pending.pop()!;
    for (const neighbor of neighbors(nodeId)) {
      if (visited.has(neighbor)) continue;
      visited.add(neighbor);
      pending.push(neighbor);
    }
  }
  return visited;
}

export function workflowPredicateSources(graph: WorkflowGraph, nodeId: string): WorkflowNode[] {
  const previous = reachable([nodeId], id => graph.edges.filter(edge => edge.target === id).map(edge => edge.source));
  return graph.nodes.filter(node => node.kind === 'agent' && node.id !== nodeId && previous.has(node.id));
}

function workflowReviewPredecessors(graph: WorkflowGraph, reviewerId: string): WorkflowNode[] {
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  if (nodes.size !== graph.nodes.length || nodes.get(reviewerId)?.kind !== 'agent') return [];
  const outgoing = (id: string) => graph.edges.filter(edge => edge.source === id);
  const reachableFromReview = reachable([reviewerId], id => outgoing(id).map(edge => edge.target));
  const sources: WorkflowNode[] = [];
  let currentId = reviewerId;
  while (true) {
    const incoming = graph.edges.filter(edge => edge.target === currentId);
    if (incoming.length !== 1 || incoming[0].branch !== 'next') return sources;
    const previous = nodes.get(incoming[0].source);
    if (previous?.kind !== 'agent' || reachableFromReview.has(previous.id) ||
        outgoing(previous.id).length !== 1) return sources;
    sources.push(previous);
    currentId = previous.id;
  }
}

export function workflowReviewSources(graph: WorkflowGraph, reviewerId: string): WorkflowNode[] {
  return workflowReviewPredecessors(graph, reviewerId).filter(node => node.reviewRetry === undefined);
}

export function workflowReviewPath(graph: WorkflowGraph, reviewerId: string, targetId: string): WorkflowNode[] {
  const reviewer = graph.nodes.find(node => node.id === reviewerId && node.kind === 'agent');
  if (!reviewer) return [];
  const sources = workflowReviewPredecessors(graph, reviewerId);
  const targetIndex = sources.findIndex(node => node.id === targetId && node.reviewRetry === undefined);
  if (targetIndex === -1) return [];
  return [...sources.slice(0, targetIndex + 1).reverse(), reviewer];
}

export function validateWorkflowGraph(graph: WorkflowGraph, agentRevisionIds: ReadonlySet<string>): WorkflowIssue[] {
  const issues: WorkflowIssue[] = [];
  if (!graph.name.trim()) issues.push({ code: 'missing_name' });
  const starts = graph.nodes.filter(node => node.kind === 'start');
  const ends = graph.nodes.filter(node => node.kind === 'end');
  if (!starts.length) issues.push({ code: 'missing_start' });
  for (const node of starts.slice(1)) issues.push({ code: 'multiple_starts', nodeId: node.id });
  if (!ends.length) issues.push({ code: 'missing_end' });
  const parallelNode = graph.nodes.find(node => node.kind === 'fanout' || node.kind === 'join');
  if (parallelNode && !findWorkflowParallelBlock(graph)) issues.push({ code: 'invalid_parallel_block', nodeId: parallelNode.id });
  const browserNode = parallelNode && graph.nodes.find(node => node.browser);
  if (browserNode) issues.push({ code: 'invalid_workflow_browser', nodeId: browserNode.id });

  const nodes = new Map<string, WorkflowNode>();
  for (const node of graph.nodes) {
    if (nodes.has(node.id)) issues.push({ code: 'duplicate_node_id', nodeId: node.id });
    else nodes.set(node.id, node);
  }

  const edgeIds = new Set<string>();
  const outgoing = new Map<string, Map<Branch, WorkflowEdge>>();
  const incoming = new Map<string, string[]>();
  for (const edge of graph.edges) {
    if (edgeIds.has(edge.id)) {
      issues.push({ code: 'duplicate_edge_id', edgeId: edge.id });
      continue;
    }
    edgeIds.add(edge.id);
    const source = nodes.get(edge.source);
    const target = nodes.get(edge.target);
    if (!source || !target || target.kind === 'start' || !WORKFLOW_OUTPUTS[source.kind].includes(edge.branch)) {
      issues.push({ code: 'invalid_edge', edgeId: edge.id });
      continue;
    }
    let nodeOutputs = outgoing.get(source.id);
    if (!nodeOutputs) outgoing.set(source.id, nodeOutputs = new Map());
    if (nodeOutputs.has(edge.branch)) {
      issues.push({ code: 'duplicate_branch', nodeId: source.id, edgeId: edge.id, branch: edge.branch });
      continue;
    }
    nodeOutputs.set(edge.branch, edge);
    const sources = incoming.get(target.id);
    if (sources) sources.push(source.id);
    else incoming.set(target.id, [source.id]);
  }

  const visited = new Set<string>();
  const visiting = new Set<string>();
  function visit(nodeId: string): void {
    visiting.add(nodeId);
    for (const edge of outgoing.get(nodeId)?.values() ?? []) {
      if (nodes.get(edge.target)?.maxVisits !== undefined) continue;
      if (visiting.has(edge.target)) issues.push({ code: 'cycle', nodeId, edgeId: edge.id });
      else if (!visited.has(edge.target)) visit(edge.target);
    }
    visiting.delete(nodeId);
    visited.add(nodeId);
  }
  // Every cycle must pass through a bounded node. Paths among the other nodes must form a DAG.
  for (const node of nodes.values()) if (node.maxVisits === undefined && !visited.has(node.id)) visit(node.id);

  const fromStart = starts.length === 1
    ? reachable([starts[0].id], id => Array.from(outgoing.get(id)?.values() ?? [], edge => edge.target)) : undefined;
  const toEnd = ends.length ? reachable(ends.map(node => node.id), id => incoming.get(id) ?? []) : undefined;
  for (const node of nodes.values()) {
    if (!node.label.trim()) issues.push({ code: 'missing_label', nodeId: node.id });
    if (fromStart && !fromStart.has(node.id)) issues.push({ code: 'unreachable', nodeId: node.id });
    if (toEnd && !toEnd.has(node.id)) issues.push({ code: 'no_end_path', nodeId: node.id });
    if (node.kind === 'agent' && (!node.agentRevisionId || !agentRevisionIds.has(node.agentRevisionId))) {
      issues.push({ code: 'missing_agent_revision', nodeId: node.id });
    }
    if (node.previousAgentOutput && !canReceiveAgentOutput(graph, node.id)) {
      issues.push({ code: 'missing_previous_agent', nodeId: node.id });
    }
    if (node.reviewRetry) {
      const { maxAttempts, reworkNodeId } = node.reviewRetry;
      const path = workflowReviewPath(graph, node.id, reworkNodeId);
      if ((node.reviewRetry.shared && graph.nodes.some(other => other.reviewRetry?.shared &&
        other.reviewRetry.reworkNodeId === reworkNodeId && other.reviewRetry.maxAttempts !== maxAttempts)) ||
        !path.length || path.some(step => (step.maxVisits ?? MAX_WORKFLOW_NODE_VISITS) < maxAttempts)) {
        issues.push({ code: 'invalid_review_retry', nodeId: node.id });
      }
    }
    if (node.kind === 'approval' && !node.detail.trim()) {
      issues.push({ code: 'missing_detail', nodeId: node.id });
    }
    if (node.kind === 'check' && node.executableCheck !== undefined) {
      if (!isWorkflowExecutableCheck(node.executableCheck) || !isWorkflowExecutablePath(node.executableCheck.executable)) {
        issues.push({ code: 'invalid_executable_check', nodeId: node.id });
      }
    } else if (node.kind === 'check' || node.kind === 'condition') {
      const predicate = node.predicate;
      if (!predicate) issues.push({ code: 'missing_predicate', nodeId: node.id });
      else {
        if (predicate.operator === 'contains' && !predicate.value.length) issues.push({ code: 'empty_contains_value', nodeId: node.id });
        if (predicate.source.type === 'agent_output') {
          const sourceId = predicate.source.nodeId;
          if (nodes.get(sourceId)?.kind !== 'agent' || !reachable([node.id], id => incoming.get(id) ?? []).has(sourceId)) {
            issues.push({ code: 'invalid_predicate_source', nodeId: node.id });
          }
        }
      }
    }
    for (const branch of WORKFLOW_OUTPUTS[node.kind]) {
      if (!outgoing.get(node.id)?.has(branch)) issues.push({ code: 'missing_branch', nodeId: node.id, branch });
    }
  }
  return issues;
}

export function describeWorkflowIssue(issue: WorkflowIssue, graph: WorkflowGraph): string {
  const node = graph.nodes.find(candidate => candidate.id === issue.nodeId);
  const label = node?.label.trim() || issue.nodeId;
  switch (issue.code) {
    case 'missing_name': return 'Введите название схемы.';
    case 'missing_start': return 'Добавьте узел «Старт».';
    case 'multiple_starts': return 'В схеме должен быть один узел «Старт».';
    case 'missing_end': return 'Добавьте узел «Финиш».';
    case 'duplicate_node_id': return `Повторяется идентификатор узла «${label}».`;
    case 'duplicate_edge_id': return `Повторяется идентификатор связи «${issue.edgeId}».`;
    case 'invalid_edge': return `Проверьте вход и выход связи «${issue.edgeId}».`;
    case 'duplicate_branch': return `У узла «${label}» две связи ведут из одного выхода.`;
    case 'cycle': return `Связь из узла «${label}» образует цикл без ограничения.`;
    case 'missing_label': return `Задайте название узла «${label}».`;
    case 'unreachable': return `Узел «${label}» недостижим от старта.`;
    case 'no_end_path': return `Из узла «${label}» нет пути к финишу.`;
    case 'missing_agent_revision': return `Выберите опубликованную ревизию для узла «${label}».`;
    case 'missing_previous_agent': return `Подключите к узлу «${label}» только шаги агентов или отключите передачу результата.`;
    case 'missing_detail': return `Заполните параметры узла «${label}».`;
    case 'missing_predicate': return `Настройте сравнение в узле «${label}».`;
    case 'invalid_predicate_source': return `Выберите результат предыдущего агента для узла «${label}».`;
    case 'empty_contains_value': return `Укажите текст для поиска в узле «${label}».`;
    case 'invalid_executable_check': return `Укажите полный локальный путь к файлу .exe и допустимые параметры в узле «${label}».`;
    case 'invalid_review_retry': return `Для повторной проверки «${label}» выберите шаг без настроенной повторной проверки в однозначной цепочке агентов. Лимиты всех шагов должны покрывать все попытки. Отдельные обратные связи в цепочке запрещены.`;
    case 'invalid_parallel_block': return 'Соедините две ветки с одним агентом в каждой общим узлом объединения. Подключите единственный финиш только к этому узлу.';
    case 'invalid_workflow_browser': return 'Общий браузер шага доступен в последовательной схеме.';
    case 'missing_branch': return `Соедините выход «${issue.branch}» узла «${label}».`;
  }
}
