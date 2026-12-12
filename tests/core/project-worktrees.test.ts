import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync, type DatabaseSyncOptions } from 'node:sqlite';
import { test } from 'node:test';
import type { Project } from '../../packages/contracts';
import { isProjectWorktreeRequest, type ProjectWorktreeCreate } from '../../packages/contracts/project-worktree';
import { migrateProjectWorktrees, PROJECT_WORKTREE_SCHEMA_VERSION, ProjectWorktrees } from '../../packages/core/project-worktrees';

const options: DatabaseSyncOptions = { enableForeignKeyConstraints: true };
const baseOid = '06abc3df'.repeat(5);

function transaction<Value>(db: DatabaseSync, operation: () => Value): Value {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function start(path = ':memory:') {
  const db = new DatabaseSync(path, options);
  const project = (root: string): Project => {
    const result = { id: randomUUID(), root, title: 'Fixture' };
    db.prepare('INSERT INTO projects (id, root, title) VALUES (?, ?, ?)').run(result.id, result.root, result.title);
    return result;
  };
  db.exec('CREATE TABLE projects (id TEXT PRIMARY KEY NOT NULL, root TEXT NOT NULL UNIQUE, title TEXT NOT NULL); PRAGMA user_version=23;');
  const source = project('fixture-source');
  transaction(db, () => migrateProjectWorktrees(db));
  return { db, project, source, journal: new ProjectWorktrees(db, operation => transaction(db, operation)) };
}

function request(projectId: string): ProjectWorktreeCreate {
  return { type: 'project.worktree.create', projectId, previewId: randomUUID(), requestId: randomUUID(), baseOid };
}

test('Worktree contract accepts exact scoped commands and a canonical SHA-1 object ID', () => {
  const create = request(randomUUID());
  assert.equal(isProjectWorktreeRequest(create), true);
  assert.equal(isProjectWorktreeRequest({ type: 'project.worktree.preview', projectId: create.projectId }), true);
  assert.equal(isProjectWorktreeRequest({ type: 'project.worktree.list', projectId: create.projectId }), true);
  const review = { type: 'project.worktree.review', projectId: create.projectId, worktreeId: randomUUID() };
  assert.equal(isProjectWorktreeRequest(review), true);
  assert.equal(isProjectWorktreeRequest({ ...review, worktreeId: '../worktrees' }), false);
  assert.equal(isProjectWorktreeRequest({ ...review, root: 'from IPC' }), false);
  for (const invalid of ['HEAD', '../worktree', 'a'.repeat(64), baseOid.toUpperCase(), `${baseOid}\n`]) {
    assert.equal(isProjectWorktreeRequest({ ...create, baseOid: invalid }), false);
  }
  assert.equal(isProjectWorktreeRequest({ ...create, previewId: 'not-an-id' }), false);
  assert.equal(isProjectWorktreeRequest({ ...create, requestId: 7 }), false);
  assert.equal(isProjectWorktreeRequest({ ...create, worktreeId: randomUUID() }), false);
  assert.equal(isProjectWorktreeRequest({ type: 'project.worktree.list', projectId: create.projectId, root: 'from IPC' }), false);
});

test('SQLite v24 reserves before materialization, isolates sources and accepts only exact replay', () => {
  const { db, project, source, journal } = start();
  try {
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, PROJECT_WORKTREE_SCHEMA_VERSION);
    assert.equal(db.prepare('SELECT root FROM projects WHERE id=?').get(source.id)?.root, source.root);
    const other = project('other-source');
    const create = request(source.id);
    assert.equal(journal.lookup(create), undefined);
    assert.deepEqual(journal.reserve(request(randomUUID())), { kind: 'rejected', reason: 'source_missing' });
    const reservation = journal.reserve(create);
    assert.equal(reservation.kind, 'reserved');
    assert.equal(reservation.worktree.status, 'creating');
    assert.equal(reservation.worktree.baseOid, baseOid);
    assert.deepEqual(journal.lookup(create), { kind: 'replayed', worktree: reservation.worktree });
    assert.deepEqual(journal.reserve(create), { kind: 'replayed', worktree: reservation.worktree });
    for (const changed of [{ projectId: other.id }, { baseOid: 'b'.repeat(40) }, { previewId: randomUUID() }]) {
      assert.deepEqual(journal.lookup({ ...create, ...changed }), { kind: 'rejected', reason: 'conflict' });
      assert.deepEqual(journal.reserve({ ...create, ...changed }), { kind: 'rejected', reason: 'conflict' });
    }
    assert.deepEqual(journal.reserve(request(source.id)), { kind: 'rejected', reason: 'source_busy' });
    assert.deepEqual(journal.list(source.id), [reservation.worktree]);
    assert.deepEqual(journal.list(other.id), []);
    assert.equal(journal.owns(source.id), undefined);
    assert.equal(journal.reserve(request(other.id)).kind, 'reserved');
    const row = db.prepare('SELECT preview_hash FROM project_worktrees WHERE id = ?').get(reservation.worktree.worktreeId);
    assert.match(String(row?.preview_hash), /^[a-f0-9]{64}$/);
    assert.ok(!JSON.stringify(journal.list(source.id)).includes(create.previewId));
  } finally { db.close(); }
});

test('Ready project registration and journal transition commit together', () => {
  const { db, project, source, journal } = start();
  try {
    const create = request(source.id);
    const reservation = journal.reserve(create);
    assert.equal(reservation.kind, 'reserved');
    const { worktreeId } = reservation.worktree;
    assert.throws(() => journal.finish(worktreeId, 'ready', () => {
      project('rolled-back-registration');
      throw new Error('registration failed');
    }), /registration failed/);
    assert.equal(db.prepare('SELECT 1 FROM projects WHERE root = ?').get('rolled-back-registration'), undefined);
    assert.equal(journal.list(source.id)[0].status, 'creating');
    assert.throws(() => journal.finish(worktreeId, 'ready', () => source), /Invalid worktree project registration/);

    let child: Project | undefined;
    const ready = journal.finish(worktreeId, 'ready', () => { child = project('managed-worktree'); return child; });
    assert.ok(child);
    assert.equal(ready.status, 'ready');
    assert.equal(ready.projectId, child.id);
    assert.deepEqual(journal.owns(child.id), { worktreeId, sourceProjectId: source.id, baseOid });
    assert.equal(journal.owns(source.id), undefined);
    assert.deepEqual(journal.list(source.id), [ready]);
    assert.deepEqual(journal.reserve(create), { kind: 'replayed', worktree: ready });
    assert.deepEqual(journal.finish(worktreeId, 'ready', () => assert.fail('Registration already committed')), ready);
    assert.equal(journal.review(source.id, worktreeId), undefined);
    assert.throws(() => journal.finish(worktreeId, 'unknown'), /already settled/);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally { db.close(); }
});

test('Restart marks a worktree unknown and fences creation for that source until explicit review', t => {
  const temp = realpathSync(tmpdir());
  const prefix = 'pi-pa-worktree-journal-';
  const directory = mkdtempSync(join(temp, prefix));
  t.after(() => {
    const checked = realpathSync(directory);
    assert.equal(dirname(checked), temp);
    assert.ok(basename(checked).startsWith(prefix));
    rmSync(checked, { recursive: true, force: true, maxRetries: 3 });
  });
  const path = join(directory, 'fixture.sqlite');
  const { db, project, source, journal } = start(path);
  const create = request(source.id);
  let worktreeId: string;
  let other: Project;
  let staleRequest: ProjectWorktreeCreate;
  let staleReceipt: ReturnType<ProjectWorktrees['finish']>;
  try {
    other = project('other-source');
    staleRequest = request(other.id);
    const failed = journal.reserve(staleRequest);
    assert.equal(failed.kind, 'reserved');
    staleReceipt = journal.finish(failed.worktree.worktreeId, 'failed', 'stale');
    assert.equal(staleReceipt.status, 'failed');
    assert.equal(staleReceipt.failure, 'stale');
    const reserved = journal.reserve(create);
    assert.equal(reserved.kind, 'reserved');
    worktreeId = reserved.worktree.worktreeId;
    assert.equal(journal.review(source.id, worktreeId), undefined);
  } finally { db.close(); }

  const reopened = new DatabaseSync(path, options);
  try {
    const restarted = new ProjectWorktrees(reopened, operation => transaction(reopened, operation));
    transaction(reopened, () => restarted.recover());
    const record = restarted.list(source.id)[0];
    assert.equal(record.status, 'unknown');
    assert.equal(record.worktreeId, worktreeId);
    assert.deepEqual(restarted.lookup(create), { kind: 'replayed', worktree: record });
    assert.deepEqual(restarted.reserve(create), { kind: 'replayed', worktree: record });
    assert.deepEqual(restarted.reserve(request(source.id)), { kind: 'rejected', reason: 'recovery_required' });
    assert.throws(() => restarted.finish(worktreeId, 'ready', () => assert.fail('Cannot register an unknown worktree')), /already settled/);
    assert.deepEqual(restarted.list(other.id), [staleReceipt]);
    assert.deepEqual(restarted.reserve(staleRequest), { kind: 'replayed', worktree: staleReceipt });
    assert.deepEqual(restarted.finish(staleReceipt.worktreeId, 'failed', 'limit'), staleReceipt);
    assert.equal(restarted.reserve(request(other.id)).kind, 'reserved');
    assert.equal(restarted.review(other.id, worktreeId), undefined);
    assert.deepEqual(restarted.list(source.id), [record]);
    const reviewed = restarted.review(source.id, worktreeId);
    assert.equal(reviewed?.status, 'unknown');
    assert.ok(reviewed.reviewedAt && Number.isFinite(Date.parse(reviewed.reviewedAt)));
    assert.deepEqual(reviewed, { ...record, reviewedAt: reviewed.reviewedAt });
    assert.deepEqual(restarted.review(source.id, worktreeId), reviewed);
    assert.deepEqual(restarted.reserve(create), { kind: 'replayed', worktree: reviewed });
    assert.equal(restarted.reserve(request(source.id)).kind, 'reserved');
  } finally { reopened.close(); }
});
