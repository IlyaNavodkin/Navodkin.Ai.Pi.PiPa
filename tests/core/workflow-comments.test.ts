import assert from 'node:assert/strict';
import { dropChatGroupSchema } from './chat-group-migration-fixture';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { isDesktopRequest, type DesktopValue } from '../../packages/contracts';
import { MAX_WORKFLOW_COMMENT_LENGTH, MAX_WORKFLOW_COMMENTS, WORKFLOW_COMMENT_PAGE_SIZE, type WorkflowComment,
  type WorkflowCommentResult, type WorkflowCommentsPage } from '../../packages/contracts/workflow-comments';
import type { WorkflowGraph } from '../../packages/contracts/workflow';
import { Core } from '../../packages/core/core';
import { CORE_SCHEMA_VERSION, Store } from '../../packages/core/store';

const graph: WorkflowGraph = { name: 'Обсуждение', nodes: [
  { id: 'start', kind: 'start', label: 'Старт', position: { x: 0, y: 1 }, detail: '' },
  { id: 'end', kind: 'end', label: 'Финиш', position: { x: 1, y: 1 }, detail: '' },
], edges: [{ id: 'route', source: 'start', target: 'end', branch: 'next' }] };

function fixture(t: TestContext): string {
  const tmp = realpathSync(tmpdir());
  const root = mkdtempSync(join(tmp, 'pi-pa-discussion-'));
  t.after(() => {
    const resolved = realpathSync(root);
    assert.equal(dirname(resolved), tmp);
    assert.ok(basename(resolved).startsWith('pi-pa-discussion-'));
    rmSync(resolved, { recursive: true, force: true, maxRetries: 3 });
  });
  return root;
}

function seed(store: Store, profile: string) {
  const projectId = store.project(profile, 'Тест').id;
  const id = randomUUID();
  store.saveWorkflow(id, 0, graph);
  const revisionId = store.publishWorkflow(id, 1).revisions[0].id;
  return { type: 'workflow.run.start', projectId, revisionId, requestId: randomUUID(), input: '' } as const;
}

function openCore(profile: string): Core {
  return new Core(profile, async () => { assert.fail('A human comment started Pi'); }, () => {});
}

function post(runId: string, body: string, requestId: string = randomUUID()) {
  return { type: 'workflow.comments.post', runId, body, requestId } as const;
}

function posted(value: DesktopValue): WorkflowCommentResult {
  assert.ok('kind' in value && value.kind === 'workflow_comment');
  return value;
}

function page(value: DesktopValue): WorkflowCommentsPage {
  assert.ok('kind' in value && value.kind === 'workflow_comments');
  return value;
}

test('human comments preserve exact text and idempotent identity across restart without adding Pi turns', async (t) => {
  const profile = fixture(t);
  const store = new Store(join(profile, 'state.sqlite'));
  const start = seed(store, profile);
  store.close();
  const core = openCore(profile);
  let command: ReturnType<typeof post>;
  let saved: WorkflowComment;
  try {
    const run = await core.handle(start);
    assert.ok('activations' in run);
    assert.equal(run.status, 'succeeded');
    command = post(run.id, '  Оставить комментарий без изменения текста.\n');
    assert.ok(isDesktopRequest(command));
    const [first, repeated] = await Promise.all([core.handle(command), core.handle(command)]);
    saved = posted(first).comment;
    assert.deepEqual(first, repeated);
    assert.equal(saved.body, command.body);
    assert.equal(saved.runId, run.id);
    await assert.rejects(core.handle({ ...command, body: command.body.trim() }), /requestId/);
    const state = await core.handle({ type: 'snapshot' });
    assert.ok('conversations' in state);
    assert.deepEqual(state.turns, []);
    assert.deepEqual(state.conversations, []);
    assert.deepEqual(await core.handle(start), run);
  } finally { await core.close(); }

  const reopened = openCore(profile);
  try {
    assert.deepEqual(page(await reopened.handle({ type: 'workflow.comments.list', runId: command.runId })).comments, [saved]);
    assert.deepEqual(posted(await reopened.handle(command)).comment, saved);
    const limit = 'x'.repeat(MAX_WORKFLOW_COMMENT_LENGTH);
    assert.ok(isDesktopRequest(post(command.runId, limit)));
    await reopened.handle(post(command.runId, limit));
    for (const body of [limit + 'x', '', ' \n\t ', 'Нуль\0']) {
      const invalid = post(command.runId, body);
      assert.equal(isDesktopRequest(invalid), false);
      await assert.rejects(reopened.handle(invalid), /длины/);
    }
  } finally { await reopened.close(); }
});

test('comment pagination stays chronological and does not skip or repeat older data after a concurrent post', async (t) => {
  const profile = fixture(t);
  const store = new Store(join(profile, 'state.sqlite'));
  const start = seed(store, profile);
  const id = store.workflowRuns.start(start);
  const other = store.workflowRuns.start({ ...start, requestId: randomUUID() });
  store.close();
  const core = openCore(profile);
  try {
    const history: WorkflowComment[] = [];
    const sharedRequestId = randomUUID();
    for (let index = 0; index < WORKFLOW_COMMENT_PAGE_SIZE + 9; index++) {
      history.push(posted(await core.handle(post(id, `Комментарий ${index}`, index === 0 ? sharedRequestId : randomUUID()))).comment);
    }
    const foreign = posted(await core.handle(post(other, 'Другой запуск', sharedRequestId))).comment;
    const latest = page(await core.handle({ type: 'workflow.comments.list', runId: id }));
    assert.deepEqual(latest.comments, history.slice(9));
    assert.equal(latest.olderCursor, history[9].id);
    const after = posted(await core.handle(post(id, 'Появился после первого чтения'))).comment;
    const older = page(await core.handle({ type: 'workflow.comments.list', runId: id, before: latest.olderCursor }));
    assert.deepEqual(older.comments, history.slice(0, 9));
    assert.equal(older.olderCursor, undefined);
    assert.equal(page(await core.handle({ type: 'workflow.comments.list', runId: id })).comments.at(-1)?.id, after.id);
    await assert.rejects(core.handle({ type: 'workflow.comments.list', runId: id, before: foreign.id }), /Страница/);
    await assert.rejects(core.handle({ type: 'workflow.comments.list', runId: randomUUID() }), /Запуск схемы не найден/);
  } finally { await core.close(); }
});

test('the history cap preserves old comments and their replay identity', async (t) => {
  const profile = fixture(t);
  const filename = join(profile, 'state.sqlite');
  const store = new Store(filename);
  const start = seed(store, profile);
  const id = store.workflowRuns.start(start);
  const first = store.workflowComments.post(id, 'first request', 'Первый комментарий').comment;
  store.close();
  const db = new DatabaseSync(filename);
  try {
    db.exec('BEGIN');
    const insert = db.prepare(`INSERT INTO workflow_comments (id, run_id, request_id, body, created_at)
      VALUES (?, ?, ?, 'Тест', '2026-01-01T00:00:00.000Z')`);
    for (let number = 1; number < MAX_WORKFLOW_COMMENTS - 1; number++) insert.run(randomUUID(), id, `fixture ${number}`);
    db.exec('COMMIT');
  } finally { db.close(); }
  const core = openCore(profile);
  try {
    await core.handle(post(id, 'Последнее место'));
    await assert.rejects(core.handle(post(id, 'Сверх лимита')), /лимит/);
    assert.deepEqual(posted(await core.handle(post(id, first.body, 'first request'))).comment, first);
    const oldest = page(await core.handle({ type: 'workflow.comments.list', runId: id, before: first.id }));
    assert.deepEqual(oldest.comments, []);
    assert.equal(oldest.olderCursor, undefined);
  } finally { await core.close(); }
});

test('v13 migration retains revert records and discussion accepts every terminal run outcome', async (t) => {
  const profile = fixture(t);
  const filename = join(profile, 'state.sqlite');
  const store = new Store(filename);
  const start = seed(store, profile);
  const statuses = ['succeeded', 'failed', 'cancelled', 'interrupted'] as const;
  const runs = statuses.map(() => store.workflowRuns.start({ ...start, requestId: randomUUID() }));
  store.close();
  const v13 = new DatabaseSync(filename);
  try {
    v13.exec(`${dropChatGroupSchema}DROP TABLE artifacts; DROP TABLE artifact_blobs;
      DROP TABLE mcp_invocations; DROP TABLE mcp_grants;
      DROP TABLE workflow_check_executions; DROP TABLE workflow_check_authorizations;
      DROP INDEX workflow_check_run_approval; ALTER TABLE workflow_runs DROP COLUMN check_approval_id;
      DROP TABLE human_questions; ALTER TABLE workflow_activations DROP COLUMN superseded_by_rework_id;
      DROP TABLE workflow_reworks; DROP TABLE workflow_comments; PRAGMA user_version = 13;`);
    const state = v13.prepare('UPDATE workflow_runs SET status = ?, node_id = NULL WHERE id = ?');
    statuses.forEach((status, index) => state.run(status, runs[index]));
    v13.prepare(`INSERT INTO project_file_reverts (project_id, preview_id, request_id, path, before_hash, after_hash, status)
      VALUES (?, ?, ?, 'fixture.txt', ?, ?, 'applied')`).run(start.projectId, randomUUID(), randomUUID(), 'a'.repeat(64), 'b'.repeat(64));
  } finally { v13.close(); }

  const migrated = openCore(profile);
  try {
    for (const [index, runId] of runs.entries()) {
      const reply = posted(await migrated.handle(post(runId, 'Текст по завершённому запуску')));
      assert.deepEqual(page(await migrated.handle({ type: 'workflow.comments.list', runId })).comments, [reply.comment]);
      const run = await migrated.handle({ type: 'workflow.run.get', runId });
      assert.ok('activations' in run);
      assert.equal(run.status, statuses[index]);
    }
  } finally { await migrated.close(); }
  const db = new DatabaseSync(filename);
  try {
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, CORE_SCHEMA_VERSION);
    assert.equal(db.prepare('SELECT status FROM project_file_reverts').get()?.status, 'applied');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { db.close(); }
});
