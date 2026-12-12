import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { isDesktopRequest, type Snapshot, type Turn } from '../../packages/contracts';
import { isChatGroupRequest, MAX_CHAT_GROUPS_PER_PROJECT, type ChatGroupRequest } from '../../packages/contracts/chat-groups';
import { ChatGroups, migrateChatGroups } from '../../packages/core/chat-groups';
import { Core } from '../../packages/core/core';
import { Store } from '../../packages/core/store';
import type { PiTurnResult } from '../../packages/pi-adapter/src';
import { dropChatGroupSchema } from './chat-group-migration-fixture';

type Create = Extract<ChatGroupRequest, { type: 'chat.group.create' }>;
type Rename = Extract<ChatGroupRequest, { type: 'chat.group.rename' }>;
type Move = Extract<ChatGroupRequest, { type: 'chat.group.move' }>;

const projectId = randomUUID();
const otherProjectId = randomUUID();
const conversationId = randomUUID();
const otherConversationId = randomUUID();
const turnId = randomUUID();

function repository(db: DatabaseSync) {
  return new ChatGroups(db, operation => {
    db.exec('BEGIN IMMEDIATE');
    try { const result = operation(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  });
}

function initialize(db: DatabaseSync) {
  db.exec(`PRAGMA foreign_keys = ON;
    CREATE TABLE projects (id TEXT PRIMARY KEY, title TEXT NOT NULL);
    CREATE TABLE conversations (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), title TEXT NOT NULL);
    CREATE TABLE turns (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id), status TEXT NOT NULL);
    PRAGMA user_version = 19;`);
  db.prepare("INSERT INTO projects VALUES (?, 'Проект'), (?, 'Другой проект')").run(projectId, otherProjectId);
  db.prepare("INSERT INTO conversations VALUES (?, ?, 'Существующий чат'), (?, ?, 'Другой чат')")
    .run(conversationId, projectId, otherConversationId, otherProjectId);
  db.prepare("INSERT INTO turns VALUES (?, ?, 'running')").run(turnId, conversationId);
  migrateChatGroups(db);
}

function fixture(t: TestContext): string {
  const base = realpathSync(tmpdir());
  const directory = mkdtempSync(join(base, 'pi-pa-chat-groups-'));
  t.after(() => {
    const target = realpathSync(directory);
    assert.equal(dirname(target), base);
    assert.ok(basename(target).startsWith('pi-pa-chat-groups-'));
    rmSync(target, { recursive: true, force: true, maxRetries: 3 });
  });
  return join(directory, 'state.sqlite');
}

test('validates group operations, expected versions, scope and one-line names', () => {
  const valid: Create = { type: 'chat.group.create', projectId, requestId: 'request-1', name: 'Проверка' };
  assert.ok(isChatGroupRequest(valid));
  assert.ok(isChatGroupRequest({ type: 'chat.group.list', projectId }));
  assert.ok(isChatGroupRequest({ type: 'chat.group.move', projectId, requestId: 'move', conversationId, groupId: null, expectedVersion: 0 }));
  for (const invalid of [{ ...valid, projectId: 'foreign path' }, { ...valid, name: '   ' }, { ...valid, name: 'Новая\nГруппа' },
    { ...valid, name: 'x'.repeat(97) }, { ...valid, requestId: 'a'.repeat(129) }, { ...valid, groupId: randomUUID() },
    { type: 'chat.group.rename', projectId, requestId: 'rename', groupId: randomUUID(), expectedVersion: 0, name: 'А' },
    { type: 'chat.group.move', projectId, requestId: 'move', conversationId, groupId: undefined, expectedVersion: 0 },
  ]) assert.equal(isChatGroupRequest(invalid), false);
});

test('v19 conversations remain ungrouped, placement and exact operation replies survive restart', t => {
  const path = fixture(t);
  let db = new DatabaseSync(path);
  const create: Create = { type: 'chat.group.create', projectId, requestId: 'create', name: '  Проверки  ' };
  try {
    initialize(db);
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 20);
    const groups = repository(db);
    assert.deepEqual(groups.list(projectId), { kind: 'chat_groups', projectId, groups: [], placements: [] });
    const created = groups.create(create);
    const { id } = created.group;
    assert.deepEqual(created, { kind: 'chat_group', group: { id, projectId, name: 'Проверки', version: 1 } });
    const move: Move = { type: 'chat.group.move', projectId, requestId: 'move', conversationId, groupId: id, expectedVersion: 0 };
    const placed = groups.move(move);
    const rename: Rename = { type: 'chat.group.rename', projectId, requestId: 'rename', groupId: id, expectedVersion: 1, name: 'В работе' };
    const renamed = groups.rename(rename);
    const removed = groups.move({ ...move, requestId: 'remove', groupId: null, expectedVersion: placed.placement.version });
    assert.deepEqual(removed, { kind: 'chat_group_placement', placement: { conversationId, groupId: null, version: 2 } });
    db.close();

    db = new DatabaseSync(path);
    db.exec('PRAGMA foreign_keys = ON;');
    const reopened = repository(db);
    assert.deepEqual(reopened.list(projectId), { kind: 'chat_groups', projectId, groups: [renamed.group], placements: [removed.placement] });
    assert.deepEqual(reopened.create({ ...create, name: 'Проверки' }), created);
    assert.deepEqual(reopened.move(move), placed);
    assert.deepEqual(reopened.rename(rename), renamed);
    assert.throws(() => reopened.create({ ...create, name: 'Другой заголовок' }), /requestId/);
    assert.throws(() => reopened.move({ ...move, requestId: 'stale-move' }), /измени/);
    assert.throws(() => reopened.rename({ ...rename, requestId: 'stale-rename', name: 'Предыдущая версия' }), /измени/);
    assert.throws(() => reopened.rename({ ...rename, requestId: create.requestId }), /requestId/);
    assert.equal(db.prepare('SELECT title FROM conversations WHERE id = ?').get(conversationId)?.title, 'Существующий чат');
    assert.deepEqual({ ...db.prepare('SELECT * FROM turns WHERE id = ?').get(turnId) }, { id: turnId, conversation_id: conversationId, status: 'running' });
  } finally { db.close(); }
});

test('mixed-project moves are refused and request IDs are scoped to projects', () => {
  const db = new DatabaseSync(':memory:');
  try {
    initialize(db);
    const groups = repository(db);
    const create: Create = { type: 'chat.group.create', projectId, requestId: 'same-token', name: 'Группа' };
    const { group: ours } = groups.create(create);
    const { group: theirs } = groups.create({ ...create, projectId: otherProjectId });
    assert.notEqual(ours.id, theirs.id);
    const move: Move = { type: 'chat.group.move', projectId, requestId: 'move', conversationId, groupId: theirs.id, expectedVersion: 0 };
    assert.throws(() => groups.move(move), /Группа не найдена/);
    assert.throws(() => groups.move({ ...move, conversationId: otherConversationId, groupId: ours.id }), /Чат не найден/);
    assert.throws(() => groups.rename({ type: 'chat.group.rename', projectId, requestId: 'rename',
      groupId: theirs.id, name: 'Другой', expectedVersion: 1 }), /Группа не найдена/);
    assert.deepEqual(groups.list(projectId), { kind: 'chat_groups', projectId, groups: [ours], placements: [] });
    assert.deepEqual(groups.list(otherProjectId), { kind: 'chat_groups', projectId: otherProjectId, groups: [theirs], placements: [] });
    assert.throws(() => db.prepare(`INSERT INTO chat_group_placements (conversation_id, project_id, group_id, version)
      VALUES (?, ?, ?, 1)`).run(conversationId, otherProjectId, theirs.id), /FOREIGN KEY/);
    const placed = groups.move({ ...move, groupId: ours.id });
    assert.deepEqual(placed.placement, { conversationId, groupId: ours.id, version: 1 });
    const untouched = groups.move({ ...move, groupId: ours.id, requestId: 'same-placement', expectedVersion: 1 });
    assert.deepEqual(untouched, placed);
  } finally { db.close(); }
});

test('group order is stable after rename and the project group limit leaves original request replay usable', () => {
  const db = new DatabaseSync(':memory:');
  try {
    initialize(db);
    const groups = repository(db);
    const first: Create = { type: 'chat.group.create', projectId, requestId: 'original', name: 'Я' };
    const initial = groups.create(first);
    for (let index = 1; index < MAX_CHAT_GROUPS_PER_PROJECT; index++) {
      groups.create({ ...first, requestId: `create-${index}`, name: `Группа ${index}` });
    }
    assert.throws(() => groups.create({ ...first, requestId: 'over-limit' }), /лимит/);
    const changed = groups.rename({ type: 'chat.group.rename', projectId, requestId: 'first-rename', groupId: initial.group.id,
      expectedVersion: 1, name: 'В' });
    assert.deepEqual(groups.list(projectId).groups.slice(0, 2).map(group => group.name), [changed.group.name, 'Группа 1']);
    assert.deepEqual(groups.create(first), initial);
    assert.equal(groups.create({ ...first, projectId: otherProjectId }).group.name, first.name);
  } finally { db.close(); }
});

test('Core opens a v19 profile and moves a streaming chat without restarting its Pi session', { timeout: 10_000 }, async t => {
  const filename = fixture(t);
  const directory = dirname(filename);
  const seed = new Store(filename);
  const project = seed.project(directory, 'Исходный проект');
  const chat = seed.newConversation(project.id);
  seed.close();
  const legacy = new DatabaseSync(filename);
  try { legacy.exec(`${dropChatGroupSchema}PRAGMA user_version = 19;`); }
  finally { legacy.close(); }

  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<PiTurnResult>();
  const done = Promise.withResolvers<void>();
  let opened = 0;
  const core = new Core(directory, async () => {
    opened++;
    return {
      prompt(_message, delta) { delta('Текущий ответ'); entered.resolve(); return finish.promise; },
      async abort() { finish.resolve({ status: 'cancelled' }); },
      async close() { finish.resolve({ status: 'cancelled' }); },
    };
  }, event => { if (event.type === 'turn' && event.turn.status === 'succeeded') done.resolve(); });
  let listed;
  try {
    const list = { type: 'chat.group.list', projectId: project.id } as const;
    assert.ok(isDesktopRequest(list));
    assert.deepEqual(await core.handle(list), { kind: 'chat_groups', projectId: project.id, groups: [], placements: [] });
    const turn = await core.handle({ type: 'turn.send', conversationId: chat.id, requestId: 'original-prompt', message: 'В ходе работы' }) as Turn;
    await entered.promise;
    const created = await core.handle({ type: 'chat.group.create', projectId: project.id, requestId: 'create-group', name: 'Проверка' });
    assert.ok('kind' in created && created.kind === 'chat_group');
    const move = { type: 'chat.group.move', projectId: project.id, requestId: 'during-stream', conversationId: chat.id,
      groupId: created.group.id, expectedVersion: 0 } as const;
    assert.ok(isDesktopRequest(move));
    assert.equal(isDesktopRequest({ ...move, expectedVersion: -1 }), false);
    assert.deepEqual(await core.handle(move), { kind: 'chat_group_placement', placement: { conversationId: chat.id, groupId: created.group.id, version: 1 } });
    const snapshot = await core.handle({ type: 'snapshot', conversationId: chat.id }) as Snapshot;
    assert.equal(snapshot.turns[0].id, turn.id);
    assert.equal(snapshot.turns[0].status, 'running');
    assert.equal(snapshot.turns[0].text, 'Текущий ответ');
    assert.equal(opened, 1);
    finish.resolve({ status: 'succeeded' });
    await done.promise;
    listed = await core.handle(list);
  } finally { await core.close(); }

  const reopened = new Core(directory, async () => assert.fail('Restoring groups launched Pi.'), () => {});
  try { assert.deepEqual(await reopened.handle({ type: 'chat.group.list', projectId: project.id }), listed); }
  finally { await reopened.close(); }
});
