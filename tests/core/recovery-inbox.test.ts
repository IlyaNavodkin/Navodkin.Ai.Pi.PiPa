import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { isDesktopRequest } from '../../packages/contracts';
import type { WorkflowGraph } from '../../packages/contracts/workflow';
import { Core } from '../../packages/core/core';
import { RecoveryInboxReader } from '../../packages/core/recovery-inbox';
import { Store } from '../../packages/core/store';

const original = 'PRIVATE_ORIGINAL_CONTENT';
const after = 'INDEX_CONTENT';

function fixture(t: TestContext): string {
  const tmp = realpathSync(tmpdir());
  const root = mkdtempSync(join(tmp, 'pi-pa-recovery-inbox-'));
  t.after(() => {
    const resolved = realpathSync(root);
    assert.equal(dirname(resolved), tmp);
    assert.ok(basename(resolved).startsWith('pi-pa-recovery-inbox-'));
    rmSync(resolved, { recursive: true, force: true, maxRetries: 3 });
  });
  return root;
}

function journal(db: DatabaseSync, projectId: string, status: 'prepared' | 'moving' | 'unknown' | 'applied' | 'failed' | 'conflict',
  path: string, choosePath?: (previewId: string) => string) {
  const previewId = randomUUID();
  const requestId = randomUUID();
  const recoveryPath = choosePath?.(previewId);
  db.prepare(`INSERT INTO project_file_reverts
    (project_id, preview_id, request_id, path, before_hash, after_hash, status, message, recovery_path)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'PRIVATE_JOURNAL_MESSAGE', ?)`)
    .run(projectId, previewId, requestId, path, createHash('sha256').update(original).digest('hex'),
      createHash('sha256').update(after).digest('hex'), status, recoveryPath ?? null);
  return { previewId, requestId, recoveryPath };
}

function interruptedRun(store: Store, projectId: string) {
  const id = randomUUID();
  store.saveAgent(id, 0, { name: 'Задача', description: '', avatar: 'grid', avatarTone: 'iris',
    model: 'default', thinking: 'default', instructions: '', piTools: [], mcpTools: [] });
  const agentRevisionId = store.publishAgent(id, 1).revisions[0].id;
  const graph: WorkflowGraph = { name: 'Тест восстановления', nodes: [
    { id: 'start', kind: 'start', label: 'Старт', position: { x: 0, y: 1 }, detail: '' },
    { id: 'agent', kind: 'agent', label: 'Агент', position: { x: 1, y: 1 }, detail: '', agentRevisionId },
    { id: 'end', kind: 'end', label: 'Финиш', position: { x: 2, y: 1 }, detail: '' },
  ], edges: [{ id: 'start', source: 'start', target: 'agent', branch: 'next' }, { id: 'finish', source: 'agent', target: 'end', branch: 'next' }] };
  const definitionId = randomUUID();
  store.saveWorkflow(definitionId, 0, graph);
  const revisionId = store.publishWorkflow(definitionId, 1).revisions[0].id;
  const runId = store.workflowRuns.start({ type: 'workflow.run.start', projectId, requestId: randomUUID(), revisionId, input: 'PRIVATE_INPUT' });
  const dispatched = store.workflowRuns.advance(runId, () => false)?.event;
  assert.ok(dispatched);
  store.state(dispatched.turn.id, 'running');
  store.intent(dispatched.turn.id);
  store.setConversationRuntimeFence(dispatched.turn.conversationId, 'blocked');
  return { runId, revisionId, conversationId: dispatched.turn.conversationId };
}

test('recovery inbox exposes only unresolved durable effects and proves the saved relative original without reconciling', async (t) => {
  const profile = fixture(t);
  const filename = join(profile, 'state.sqlite');
  const root = join(profile, 'project');
  const otherRoot = join(profile, 'other');
  mkdirSync(root);
  mkdirSync(otherRoot);
  const store = new Store(filename);
  const project = store.project(root, 'Project');
  const other = store.project(otherRoot, 'Other project');
  const blocked = store.newConversation(project.id);
  store.setConversationRuntimeFence(blocked.id, 'blocked');
  const workflow = interruptedRun(store, project.id);
  store.close();

  const db = new DatabaseSync(filename);
  const moving = journal(db, project.id, 'moving', 'src/missing.txt');
  const completed = journal(db, project.id, 'unknown', 'present.txt', id => `.pi-pa-revert-${id}/original`);
  const otherJournal = journal(db, other.id, 'unknown', 'check.txt', () => join(profile, 'PRIVATE_MALICIOUS_PATH'));
  journal(db, project.id, 'prepared', 'ignored-prepared.txt');
  journal(db, project.id, 'applied', 'ignored-applied.txt');
  journal(db, project.id, 'conflict', 'ignored-conflict.txt');
  journal(db, project.id, 'failed', 'ignored-failed.txt');
  journal(db, project.id, 'unknown', '../PRIVATE_PATH');
  const recovery = `src/.pi-pa-revert-${moving.previewId}/original`;
  mkdirSync(dirname(join(root, recovery)), { recursive: true });
  writeFileSync(join(root, recovery), original);
  assert.ok(completed.recoveryPath);
  mkdirSync(dirname(join(root, completed.recoveryPath)), { recursive: true });
  writeFileSync(join(root, completed.recoveryPath), 'NOT_THE_ORIGINAL');
  writeFileSync(join(root, 'present.txt'), after);
  const before = db.prepare('SELECT preview_id, status, recovery_path FROM project_file_reverts ORDER BY rowid').all();
  db.close();

  const core = new Core(profile, async () => { assert.fail('Recovery inbox started Pi'); }, () => {});
  try {
    const request = { type: 'recovery.list', projectId: project.id } as const;
    assert.ok(isDesktopRequest(request));
    assert.equal(isDesktopRequest({ ...request, projectId: '../private' }), false);
    const scoped = await core.handle(request);
    assert.ok('kind' in scoped && scoped.kind === 'recovery_inbox');
    assert.deepEqual(scoped, { kind: 'recovery_inbox', truncated: false, items: [
      { kind: 'project_revert', projectId: project.id, previewId: completed.previewId, status: 'unknown', path: 'present.txt' },
      { kind: 'project_revert', projectId: project.id, previewId: moving.previewId, status: 'moving', path: 'src/missing.txt', targetMissing: true, recoveryPath: recovery },
      { kind: 'workflow_run', projectId: project.id, status: 'interrupted', ...workflow },
      { kind: 'chat_runtime', projectId: project.id, conversationId: blocked.id, status: 'blocked' },
    ] });
    const all = await core.handle({ type: 'recovery.list' });
    assert.ok('kind' in all && all.kind === 'recovery_inbox');
    assert.equal(all.items.length, 5);
    assert.ok(all.items.some(item => item.kind === 'project_revert' && item.previewId === otherJournal.previewId && item.recoveryPath === undefined));
    assert.doesNotMatch(JSON.stringify(all), /PRIVATE_|INDEX_CONTENT/);
  } finally { await core.close(); }
  const afterListing = new DatabaseSync(filename, { readOnly: true });
  try { assert.deepEqual(afterListing.prepare('SELECT preview_id, status, recovery_path FROM project_file_reverts ORDER BY rowid').all(), before); }
  finally { afterListing.close(); }
});

test('recovery skips active effects, drops resolved rows during reads, and bounds its result', async (t) => {
  const profile = fixture(t);
  const filename = join(profile, 'state.sqlite');
  const store = new Store(filename);
  const project = store.project(profile, 'Project');
  const busyChat = store.newConversation(project.id);
  store.setConversationRuntimeFence(busyChat.id, 'blocked');
  store.close();
  const db = new DatabaseSync(filename);
  try {
    for (let index = 0; index < 23; index++) journal(db, project.id, 'unknown', `file-${index}.txt`);
    journal(db, project.id, 'moving', 'active.txt');
    const resolving = journal(db, project.id, 'moving', 'resolving.txt');
    let checks = 0;
    const reader = new RecoveryInboxReader(db, { isRecoveryBusy: (_projectId, path) => {
      if (path === 'active.txt') return true;
      if (path === 'resolving.txt' && ++checks === 2) {
        db.prepare("UPDATE project_file_reverts SET status = 'applied' WHERE preview_id = ?").run(resolving.previewId);
      }
      return false;
    } });
    const result = await reader.list(project.id, id => id === busyChat.id);
    assert.equal(result.items.length, 20);
    assert.equal(result.truncated, true);
    assert.ok(result.items.every(item => item.kind === 'project_revert' && item.path.startsWith('file-')));
    assert.equal(checks, 2);
  } finally { db.close(); }
});

test('recovery scopes unknown executable checks and identifies each activation without exposing check data', async (t) => {
  const profile = fixture(t);
  const filename = join(profile, 'state.sqlite');
  const store = new Store(filename);
  const project = store.project(profile, 'Project');
  const other = store.project(join(profile, 'other'), 'Other project');
  const executable = 'C:\\PRIVATE_PROJECT\\Verify.exe';
  const args = ['PRIVATE_ARG'];
  const graph: WorkflowGraph = { name: 'Исполняемая проверка', nodes: [
    { id: 'start', kind: 'start', label: 'Начало', position: { x: 0, y: 1 }, detail: '' },
    { id: 'check', kind: 'check', label: 'Проверка', position: { x: 1, y: 1 }, detail: '',
      executableCheck: { executable, args, timeoutMs: 2000 } },
    { id: 'end', kind: 'end', label: 'Финиш', position: { x: 2, y: 1 }, detail: '' },
  ], edges: [
    { id: 'next', source: 'start', target: 'check', branch: 'next' },
    { id: 'pass', source: 'check', target: 'end', branch: 'pass' },
    { id: 'fail', source: 'check', target: 'end', branch: 'fail' },
    { id: 'block', source: 'check', target: 'end', branch: 'block' },
  ] };
  const definitionId = randomUUID();
  store.saveWorkflow(definitionId, 0, graph);
  const revisionId = store.publishWorkflow(definitionId, 1).revisions[0].id;
  store.close();

  const db = new DatabaseSync(filename);
  try {
    const insertRun = db.prepare(`INSERT INTO workflow_runs
      (id, project_id, revision_id, request_id, request_hash, status, input, max_activations, node_id, created_at, updated_at, check_approval_id)
      VALUES (?, ?, ?, ?, ?, ?, 'PRIVATE_RUN_INPUT', 8, ?, ?, ?, ?)`);
    const insertActivation = db.prepare(`INSERT INTO workflow_activations (id, run_id, node_id, visit_no, label, kind, status)
      VALUES (?, ?, 'check', 1, 'Проверка', 'check', ?)`);
    const insertAuthorization = db.prepare(`INSERT INTO workflow_check_authorizations
      (run_id, node_id, executable, args, cwd, timeout_ms, sha256, grant_mac) VALUES (?, 'check', ?, ?, ?, 2000, ?, ?)`);
    const insertCheck = db.prepare(`INSERT INTO workflow_check_executions (activation_id, run_id, node_id, status, exit_code, stdout, stderr)
      VALUES (?, ?, 'check', ?, ?, 'PRIVATE_STDOUT', 'PRIVATE_STDERR')`);
    function seedCheck(projectId: string, status: 'queued' | 'dispatched' | 'pass' | 'fail' | 'block' | 'unknown' | 'cancelled') {
      const runId = randomUUID();
      const activationId = randomUUID();
      const time = new Date().toISOString();
      const active = status === 'queued' || status === 'dispatched';
      const runStatus = active ? 'running' : status === 'unknown' ? 'interrupted' : status === 'cancelled' ? 'cancelled' : 'succeeded';
      insertRun.run(runId, projectId, revisionId, randomUUID(), 'a'.repeat(64), runStatus, active ? 'check' : null, time, time, randomUUID());
      insertActivation.run(activationId, runId, active ? 'running' : runStatus);
      insertAuthorization.run(runId, executable, JSON.stringify(args), 'C:\\PRIVATE_PROJECT', 'b'.repeat(64), 'c'.repeat(64));
      insertCheck.run(activationId, runId, status, status === 'pass' ? 0 : status === 'fail' ? 7 : null);
      return { kind: 'workflow_check', projectId, runId, activationId, status: 'unknown' };
    }
    const unknown = seedCheck(project.id, 'unknown');
    const outsideScope = seedCheck(other.id, 'unknown');
    for (const status of ['queued', 'dispatched', 'pass', 'fail', 'block', 'cancelled'] as const) seedCheck(project.id, status);
    const readJournal = db.prepare('SELECT * FROM workflow_check_executions ORDER BY rowid');
    const before = readJournal.all();
    const reader = new RecoveryInboxReader(db, { isRecoveryBusy: () => false });
    assert.deepEqual(await reader.list(project.id, () => false), { kind: 'recovery_inbox', items: [unknown], truncated: false });
    const all = await reader.list(undefined, () => false);
    assert.deepEqual(all, { kind: 'recovery_inbox', items: [outsideScope, unknown], truncated: false });
    assert.doesNotMatch(JSON.stringify(all), /PRIVATE_|Verify\.exe/);
    assert.deepEqual(readJournal.all(), before);

    const newest = Array.from({ length: 20 }, () => seedCheck(other.id, 'unknown')).reverse();
    assert.deepEqual(await reader.list(other.id, () => false), { kind: 'recovery_inbox', items: newest, truncated: true });
  } finally { db.close(); }
});
