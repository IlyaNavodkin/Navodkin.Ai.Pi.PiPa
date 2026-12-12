import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { AgentSettings } from '../../packages/contracts';
import { CORE_SCHEMA_VERSION, Store } from '../../packages/core/store';

const draft: AgentSettings = {
  name: 'Ревизор', description: 'Проверяет изменения.', avatar: 'grid', avatarTone: 'dusk',
  model: 'default', thinking: 'default', instructions: 'Проверь изменения.', piTools: ['find', 'read'], mcpTools: [],
};

function fixture(t: TestContext): string {
  const root = realpathSync(tmpdir());
  const profile = mkdtempSync(join(root, 'pi-pa-catalog-'));
  t.after(() => {
    const resolved = realpathSync(profile);
    assert.equal(dirname(resolved), root);
    rmSync(resolved, { recursive: true, force: true, maxRetries: 3 });
  });
  return join(profile, 'state.sqlite');
}

test('agent drafts use optimistic versions and deduplicate write retries', (t) => {
  const store = new Store(fixture(t));
  try {
    const id = randomUUID();
    const created = store.saveAgent(id, 0, draft);
    assert.equal(created.draftVersion, 1);
    assert.deepEqual(store.saveAgent(id, 0, { ...draft, piTools: ['read', 'find'] }), created);
    assert.throws(() => store.saveAgent(id, 0, { ...draft, instructions: 'Конфликт.' }), /черновик/i);

    const second = { ...draft, name: 'Новый ревизор' };
    const changed = store.saveAgent(id, 1, second);
    assert.equal(changed.draftVersion, 2);
    assert.deepEqual(changed.draft, second);
    assert.deepEqual(store.saveAgent(id, 1, second), changed);
    assert.deepEqual(store.saveAgent(id, 2, second), changed);
    assert.throws(() => store.saveAgent(id, 0, second), /черновик/i);
    assert.deepEqual(store.listAgents(), [changed]);
  } finally {
    store.close();
  }
});

test('publication is explicit and repeatable and conversations keep the original revision after restart', (t) => {
  const filename = fixture(t);
  const store = new Store(filename);
  let publishedId: string;
  let pinnedId: string;
  let defaultId: string;
  try {
    const id = randomUUID();
    const project = store.project('sample-project', 'Sample');
    const empty = store.saveAgent(id, 0, { ...draft, name: '   ' });
    assert.throws(() => store.publishAgent(id, empty.draftVersion), /имя|название/i);
    assert.throws(() => store.newConversation(project.id, id), /ревизи/i);
    defaultId = store.newConversation(project.id).id;

    const saved = store.saveAgent(id, empty.draftVersion, draft);
    const first = store.publishAgent(id, saved.draftVersion);
    assert.deepEqual(store.publishAgent(id, saved.draftVersion), first);
    assert.equal(first.revisions.length, 1);
    assert.equal(first.revisions[0].number, 1);
    assert.equal(first.revisions[0].draftVersion,saved.draftVersion);
    publishedId = first.revisions[0].id;
    pinnedId = store.newConversation(project.id, publishedId).id;

    const next = store.saveAgent(id, saved.draftVersion, { ...draft, name: 'Новая версия', instructions: 'Новые инструкции.' });
    assert.throws(() => store.publishAgent(id, saved.draftVersion), /черновик/i);
    const second = store.publishAgent(id, next.draftVersion);
    assert.deepEqual(second.revisions.map(({ number }) => number), [1, 2]);
    assert.deepEqual(second.revisions.map(r=>r.draftVersion),[saved.draftVersion,next.draftVersion]);
    assert.notEqual(second.revisions[1].id, publishedId);
    assert.deepEqual(second.revisions[0], first.revisions[0]);
  } finally {
    store.close();
  }

  const reopened = new Store(filename);
  try {
    assert.deepEqual(reopened.conversationAgentSettings(pinnedId), draft);
    assert.equal(reopened.conversationAgentSettings(defaultId), undefined);
    assert.deepEqual(reopened.snapshot().conversations.map(({ agentRevisionId }) => agentRevisionId), [null, publishedId]);
  } finally {
    reopened.close();
  }
});

test('turns keep their enqueue-time author across rebinding, replay, fork and restart', (t) => {
  const filename = fixture(t);
  const store = new Store(filename);
  const id = randomUUID();
  let source: string;
  let branch: string;
  const expected: ({ id: string; name: string; number: number } | null)[] = [null];
  try {
    const project = store.project('sample-project', 'Sample');
    source = store.newConversation(project.id).id;
    const finish = (key: string) => {
      const { turn, event } = store.enqueue(source, key, key);
      assert.deepEqual(event?.turn.agentRevision, expected.at(-1));
      assert.deepEqual(store.queued(source)?.agentRevision, expected.at(-1));
      store.state(turn.id, 'running');
      store.state(turn.id, 'succeeded');
    };
    finish('plain');
    for (const [i, name] of [draft.name, 'Второе имя'].entries()) {
      store.saveAgent(id, i, { ...draft, name });
      const revision = store.publishAgent(id, i + 1).revisions[i];
      store.bindAgent(source, i, revision.id);
      expected.push({ id: revision.id, name, number: i + 1 });
      finish('revision ' + i);
    }
    store.bindAgent(source, 2, null);
    expected.push(null);
    finish('plain again');
    assert.deepEqual(store.enqueue(source, 'revision 0', 'revision 0').turn.agentRevision, expected[1]);
    const intent = store.chatForks.begin(source, randomUUID(), true);
    store.chatForks.dispatch(intent);
    branch = store.chatForks.finish(intent).id;
  } finally { store.close(); }
  const reopened = new Store(filename);
  try {
    for (const chat of [source, branch]) {
      assert.deepEqual(reopened.snapshot(chat).turns.map(turn => turn.agentRevision), expected);
    }
  } finally { reopened.close(); }
});

test('v42 turns remain unassigned in history even when an agent is currently pinned', (t) => {
  const filename = fixture(t);
  const store = new Store(filename);
  let chat: string;
  let revisionId: string;
  try {
    const agent = store.saveAgent(randomUUID(), 0, draft);
    revisionId = store.publishAgent(agent.id, agent.draftVersion).revisions[0].id;
    chat = store.newConversation(store.project('sample-project', 'Sample').id).id;
    const { turn } = store.enqueue(chat, 'old', 'old');
    store.state(turn.id, 'running');
    store.state(turn.id, 'succeeded');
    store.bindAgent(chat, 0, revisionId);
  } finally { store.close(); }
  const old = new DatabaseSync(filename);
  try { old.exec('ALTER TABLE turns DROP COLUMN agent_revision; PRAGMA user_version=42;'); }
  finally { old.close(); }
  const migrated = new Store(filename);
  try {
    assert.equal('agentRevision' in migrated.snapshot(chat).turns[0], false);
    assert.equal(migrated.enqueue(chat, 'new', 'new').turn.agentRevision?.id, revisionId);
  } finally { migrated.close(); }
});

for (const version of [1, 2]) {
  test(`migrates schema v${version} with an existing chat and dispatched turn`, (t) => {
    const filename = fixture(t);
    const old = new DatabaseSync(filename);
    try {
      old.exec(`
        CREATE TABLE projects (id TEXT PRIMARY KEY, root TEXT NOT NULL UNIQUE, title TEXT NOT NULL);
        CREATE TABLE conversations (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), title TEXT NOT NULL);
        CREATE TABLE turns (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id),
          message TEXT NOT NULL, text TEXT NOT NULL DEFAULT '', error TEXT, status TEXT NOT NULL
          ${version === 2 ? ', dispatched INTEGER NOT NULL DEFAULT 0 CHECK (dispatched IN (0, 1))' : ''});
        CREATE TABLE events (seq INTEGER PRIMARY KEY, turn_id TEXT NOT NULL REFERENCES turns(id), type TEXT NOT NULL, data TEXT NOT NULL);
        INSERT INTO projects VALUES ('p', 'prior-root', 'Old project');
        INSERT INTO conversations VALUES ('c', 'p', 'Old chat');
        INSERT INTO turns (id, conversation_id, message, text, status) VALUES ('t', 'c', 'Prompt', 'Partial', 'running');
        ${version === 2 ? "UPDATE turns SET dispatched = 1 WHERE id = 't';" : ''}
        INSERT INTO events VALUES (1, 't', 'turn.text', '{}');
        PRAGMA user_version = ${version};
      `);
    } finally {
      old.close();
    }

    const store = new Store(filename);
    try {
      store.recover('Unknown outcome');
      const state = store.snapshot();
      assert.equal(state.conversations[0].agentRevisionId, null);
      assert.equal(state.turns[0].text, 'Partial');
      assert.equal(state.turns[0].status, 'interrupted');
      assert.equal(state.watermark, 2);
      assert.deepEqual(store.listAgents(), []);
    } finally {
      store.close();
    }

    const migrated = new DatabaseSync(filename, { enableForeignKeyConstraints: true });
    try {
      assert.equal(migrated.prepare('PRAGMA user_version').get()?.user_version, CORE_SCHEMA_VERSION);
      assert.throws(
        () => migrated.exec("UPDATE conversations SET agent_revision_id = 'missing-revision' WHERE id = 'c';"),
        /FOREIGN KEY/i,
      );
    } finally {
      migrated.close();
    }
  });
}

test('a failed migration rolls back schema changes and leaves the old version intact', (t) => {
  const filename = fixture(t);
  const old = new DatabaseSync(filename);
  try {
    old.exec("CREATE TABLE turns (id TEXT PRIMARY KEY, status TEXT NOT NULL); PRAGMA user_version = 1;");
  } finally {
    old.close();
  }

  // The incomplete fixture makes the last ALTER fail after the previous DDL has run.
  assert.throws(() => new Store(filename), /no such table: conversations/i);
  const reopened = new DatabaseSync(filename);
  try {
    assert.equal(reopened.prepare('PRAGMA user_version').get()?.user_version, 1);
    assert.deepEqual(reopened.prepare('PRAGMA table_info(turns)').all().map(row => row.name), ['id', 'status']);
    assert.equal(reopened.prepare("SELECT name FROM sqlite_schema WHERE name = 'agent_revisions'").get(), undefined);
  } finally {
    reopened.close();
  }
});
