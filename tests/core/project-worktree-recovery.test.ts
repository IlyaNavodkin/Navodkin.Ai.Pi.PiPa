import assert from 'node:assert/strict';
import childProcess = require('node:child_process');
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { Conversation, Project, Turn } from '../../packages/contracts';
import type { ProjectWorktreeCreate } from '../../packages/contracts/project-worktree';
import { Core } from '../../packages/core/core';
import { CORE_SCHEMA_VERSION, Store } from '../../packages/core/store';
import { dropWorkflowParallelSchema } from './chat-group-migration-fixture';

const baseOid = '06abc3df'.repeat(5);

function fixture(t: TestContext): string {
  const tmp = realpathSync.native(tmpdir());
  const prefix = 'pi-pa-worktree-recovery-';
  const directory = mkdtempSync(join(tmp, prefix));
  t.after(() => {
    const target = realpathSync.native(directory);
    assert.equal(dirname(target), tmp);
    assert.ok(basename(target).startsWith(prefix));
    rmSync(target, { recursive: true, force: true, maxRetries: 3 });
  });
  return directory;
}

function createRequest(projectId: string): ProjectWorktreeCreate {
  return { type: 'project.worktree.create', projectId, previewId: randomUUID(), baseOid, requestId: randomUUID() };
}

function history(store: Store, project: Project, marker: string): { conversation: Conversation; turn: Turn } {
  const conversation = store.newConversation(project.id);
  const { turn } = store.enqueue(conversation.id, randomUUID(), marker);
  store.append(turn.id, marker + ' completed');
  store.state(turn.id, 'succeeded');
  return { conversation, turn: store.turn(turn.id) };
}

function noProvider(profile: string, t: TestContext) {
  const open = t.mock.fn(async () => assert.fail('Restoring or inspecting the profile must not start Pi'));
  return { core: new Core(profile, open, () => {}), open };
}

async function assertDirectory(core: Core, projectId: string, markerFile: string) {
  const value = await core.handle({ type: 'project.files.list', projectId, segments: [] });
  assert.ok('kind' in value && value.kind === 'directory' && value.status === 'ok');
  assert.deepEqual(value.entries, [{ name: markerFile, type: 'file' }]);
}

test('Core recovers a partial worktree without replay and an alternate profile retains history without old checkout access', async t => {
  const directory = fixture(t);
  const profile = join(directory, 'original-profile');
  const restoredProfile = join(directory, 'restored-profile');
  const sourceRoot = join(directory, 'source');
  mkdirSync(profile);
  mkdirSync(restoredProfile);
  mkdirSync(sourceRoot);
  writeFileSync(join(sourceRoot, 'source.txt'), 'normal source');

  const statePath = join(profile, 'state.sqlite');
  const store = new Store(statePath);
  let source: Project;
  let readyProject: Project;
  let readyHistory: ReturnType<typeof history>;
  let sourceHistory: ReturnType<typeof history>;
  let partialRequest: ProjectWorktreeCreate;
  let partialWorktreeId: string;
  let partialDirectory: string;
  try {
    source = store.project(sourceRoot, 'Source repo');
    sourceHistory = history(store, source, 'Source history');
    const ready = store.projectWorktrees.reserve(createRequest(source.id));
    assert.equal(ready.kind, 'reserved');
    const readyRoot = join(profile, 'worktrees', ready.worktree.worktreeId);
    mkdirSync(readyRoot, { recursive: true });
    writeFileSync(join(readyRoot, 'managed.txt'), 'managed file remains on original disk');
    const registered = store.projectWorktrees.finish(ready.worktree.worktreeId, 'ready', () => store.project(readyRoot, 'Managed checkout'));
    assert.equal(registered.status, 'ready');
    readyProject = store.getProject(registered.projectId);
    readyHistory = history(store, readyProject, 'Managed history');

    partialRequest = createRequest(source.id);
    const partial = store.projectWorktrees.reserve(partialRequest);
    assert.equal(partial.kind, 'reserved');
    partialWorktreeId = partial.worktree.worktreeId;
    partialDirectory = join(profile, 'worktrees', partialWorktreeId);
    mkdirSync(partialDirectory);
    writeFileSync(join(partialDirectory, 'incomplete.txt'), 'incomplete checkout retained for manual inspection');
  } finally { store.close(); }

  const spawned = t.mock.method(childProcess, 'spawn', () => assert.fail('A recovered create must never start Git'));
  const { core: original, open: openOriginal } = noProvider(profile, t);
  try {
    const listing = await original.handle({ type: 'project.worktree.list', projectId: source.id });
    assert.ok('kind' in listing && listing.kind === 'project_worktree_list');
    assert.equal(listing.projectId, source.id);
    assert.deepEqual(listing.worktrees.map(worktree => worktree.status), ['unknown', 'ready']);
    assert.equal(listing.worktrees[0].worktreeId, partialWorktreeId);
    const replay = await original.handle(partialRequest);
    assert.deepEqual(replay, { kind: 'project_worktree_result', status: 'unknown', worktree: listing.worktrees[0] });
    assert.deepEqual(await original.handle({ ...partialRequest, baseOid: 'f'.repeat(40) }),
      { kind: 'project_worktree_result', status: 'rejected', reason: 'conflict' });
    assert.equal(spawned.mock.callCount(), 0);
    assert.deepEqual(await readdir(partialDirectory), ['incomplete.txt']);
    assert.equal(await readFile(join(partialDirectory, 'incomplete.txt'), 'utf8'), 'incomplete checkout retained for manual inspection');
    const snapshot = await original.handle({ type: 'snapshot' });
    assert.ok('projects' in snapshot);
    assert.deepEqual(snapshot.projects.map(project => project.id), [source.id, readyProject.id]);
    await assert.rejects(original.handle({ type: 'project.create', root: partialDirectory }), /списке проектов профиля/);
    await assertDirectory(original, source.id, 'source.txt');
    await assertDirectory(original, readyProject.id, 'managed.txt');
    assert.equal(openOriginal.mock.callCount(), 0);
  } finally { await original.close(); }

  const closedDb = new DatabaseSync(statePath, { readOnly: true });
  try { await backup(closedDb, join(restoredProfile, 'state.sqlite')); }
  finally { closedDb.close(); }

  const { core: restored, open: openRestored } = noProvider(restoredProfile, t);
  try {
    const snapshot = await restored.handle({ type: 'snapshot' });
    assert.ok('projects' in snapshot);
    assert.deepEqual(snapshot.projects.map(project => project.id), [source.id, readyProject.id]);
    assert.ok(snapshot.conversations.some(conversation => conversation.id === readyHistory.conversation.id));
    assert.deepEqual(snapshot.turns, [sourceHistory.turn, readyHistory.turn]);
    assert.deepEqual((await readdir(join(profile, 'worktrees'))).sort(), [basename(readyProject.root), partialWorktreeId].sort());
    await assert.rejects(restored.handle({ type: 'project.files.list', projectId: readyProject.id, segments: [] }), /Рабочая копия Git этого профиля недоступна/);
    await assert.rejects(restored.handle({ type: 'conversation.create', projectId: readyProject.id }), /Рабочая копия Git этого профиля недоступна/);
    await assertDirectory(restored, source.id, 'source.txt');
    const created = await restored.handle({ type: 'conversation.create', projectId: source.id });
    assert.ok('projectId' in created && created.projectId === source.id);
    const review = { type: 'project.worktree.review', projectId: source.id, worktreeId: partialWorktreeId } as const;
    assert.deepEqual(await restored.handle({ ...review, projectId: readyProject.id }),
      { kind: 'project_worktree_result', status: 'rejected', reason: 'invalid' });
    const reviewed = await restored.handle(review);
    assert.ok('kind' in reviewed && reviewed.kind === 'project_worktree_result' && reviewed.status === 'unknown');
    assert.ok(reviewed.worktree.status === 'unknown' && reviewed.worktree.reviewedAt);
    assert.deepEqual(await restored.handle(review), reviewed);
    assert.deepEqual(await restored.handle(partialRequest), reviewed);
    assert.deepEqual(await readdir(partialDirectory), ['incomplete.txt']);
    assert.equal(spawned.mock.callCount(), 0);
    assert.equal(openRestored.mock.callCount(), 0);
  } finally { await restored.close(); }
});

test('Core upgrades a v23 chat without inventing feed events and opens an empty worktree journal', async t => {
  const profile = fixture(t);
  const statePath = join(profile, 'state.sqlite');
  const store = new Store(statePath);
  let project: Project;
  let saved: ReturnType<typeof history>;
  try {
    project = store.project(profile, 'Legacy project');
    saved = history(store, project, 'Legacy conversation');
  } finally { store.close(); }

  const old = new DatabaseSync(statePath);
  try { old.exec(`${dropWorkflowParallelSchema}DROP TABLE project_worktrees; PRAGMA user_version = 23;`); }
  finally { old.close(); }

  const { core, open } = noProvider(profile, t);
  try {
    const snapshot = await core.handle({ type: 'snapshot', conversationId: saved.conversation.id });
    assert.ok('turns' in snapshot);
    // The v23 fixture predates chat_feed, which was introduced in schema 34.
    const { feed, ...legacyTurn } = saved.turn;
    assert.ok(feed?.length);
    assert.deepEqual(snapshot.turns, [legacyTurn]);
    assert.deepEqual(await core.handle({ type: 'project.worktree.list', projectId: project.id }),
      { kind: 'project_worktree_list', projectId: project.id, worktrees: [] });
    const diagnostics = await core.handle({ type: 'workspace.diagnostics' });
    assert.ok('schemaVersion' in diagnostics && diagnostics.schemaVersion === CORE_SCHEMA_VERSION);
    assert.equal(open.mock.callCount(), 0);
  } finally { await core.close(); }
});
