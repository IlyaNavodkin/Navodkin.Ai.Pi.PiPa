import assert from 'node:assert/strict';
import { dropChatGroupSchema, dropChatModeSchema } from './chat-group-migration-fixture';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { BrowserAnnotation, BrowserInputRequest } from '../../packages/contracts/browser';
import { CORE_SCHEMA_VERSION, Store } from '../../packages/core/store';

const privateFill = 'PRIVATE_BROWSER_FILL_FIXTURE';
const privateToolData = 'PRIVATE_TOOL_RESULT_FIXTURE';
const unknownOutcome = 'Unknown outcome after restart.';

function fixture(t: TestContext): string {
  const root = realpathSync(tmpdir());
  const directory = mkdtempSync(join(root, 'pi-pa-activity-test-'));
  t.after(() => {
    const resolved = realpathSync(directory);
    assert.equal(dirname(resolved), root);
    rmSync(resolved, { recursive: true, force: true, maxRetries: 3 });
  });
  return join(directory, 'state.sqlite');
}

function inputRequest(projectId: string, conversationId: string, kind: 'click' | 'fill'): BrowserInputRequest {
  return {
    actionId: randomUUID(), projectId, conversationId, type: 'input',
    target: { tabId: randomUUID(), documentId: randomUUID(), snapshotId: randomUUID(), ref: 'e1' },
    operation: kind === 'click' ? { kind } : { kind, text: privateFill },
  };
}

test('parallel agents do not split one another’s Markdown into individual tokens', t=>{
  const file=fixture(t);
  const store=new Store(file);
  let first:string;
  try{
    const project=store.project('parallel','Parallel');
    const ids=['a','b','c'].map(key=>store.enqueue(store.newConversation(project.id).id,key,'Solve').turn.id);
    first=ids[0];
    for (const fragment of ['**','Решение',':**','\n','9','x',' + ','4']){
      for (const id of ids)store.append(id,fragment);
    }
    for (const id of ids){
      const turn=store.turn(id);
      assert.equal(turn.text,'**Решение:**\n9x + 4');
      assert.equal(turn.feed?.filter(entry=>entry.kind==='text').length,1);
    }
  }finally{store.close()}
  const reopened=new Store(file);
  try{assert.equal(reopened.turn(first).feed?.filter(entry=>entry.kind==='text').length,1)}
  finally{reopened.close()}
});

test('upgrades a v3 turn and keeps its original request idempotent', (t) => {
  const filename = fixture(t);
  const projectId = randomUUID();
  const conversationId = randomUUID();
  const legacyTurnId = randomUUID();
  const originalMessage = 'Legacy message';
  const originalText = 'Answer stored before migration.';
  const legacy = new DatabaseSync(filename);
  try {
    legacy.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, root TEXT NOT NULL UNIQUE, title TEXT NOT NULL);
      CREATE TABLE agent_definitions (id TEXT PRIMARY KEY, draft_version INTEGER NOT NULL, draft_settings TEXT NOT NULL);
      CREATE TABLE agent_revisions (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES agent_definitions(id),
        number INTEGER NOT NULL, draft_version INTEGER NOT NULL, settings TEXT NOT NULL,
        UNIQUE (agent_id, number), UNIQUE (agent_id, draft_version));
      CREATE TABLE conversations (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
        title TEXT NOT NULL, agent_revision_id TEXT REFERENCES agent_revisions(id));
      CREATE TABLE turns (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id),
        message TEXT NOT NULL, text TEXT NOT NULL DEFAULT '', error TEXT, dispatched INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL);
      CREATE TABLE commands (conversation_id TEXT NOT NULL REFERENCES conversations(id), request_id TEXT NOT NULL,
        payload_hash TEXT NOT NULL, turn_id TEXT NOT NULL UNIQUE REFERENCES turns(id), PRIMARY KEY (conversation_id, request_id));
      CREATE TABLE events (seq INTEGER PRIMARY KEY, turn_id TEXT NOT NULL REFERENCES turns(id), type TEXT NOT NULL, data TEXT NOT NULL);
      PRAGMA user_version = 3;
    `);
    legacy.prepare('INSERT INTO projects VALUES (?, ?, ?)').run(projectId, 'sample-project', 'Legacy project');
    legacy.prepare('INSERT INTO conversations VALUES (?, ?, ?, NULL)').run(conversationId, projectId, 'Legacy chat');
    legacy.prepare("INSERT INTO turns VALUES (?, ?, ?, ?, NULL, 1, 'succeeded')").run(legacyTurnId, conversationId, originalMessage, originalText);
    legacy.prepare('INSERT INTO commands VALUES (?, ?, ?, ?)').run(
      conversationId, 'legacy-request', createHash('sha256').update(originalMessage).digest('hex'), legacyTurnId,
    );
    legacy.prepare("INSERT INTO events VALUES (17, ?, 'turn.text', ?)").run(legacyTurnId, JSON.stringify({ delta: originalText }));
  } finally {
    legacy.close();
  }

  const annotation: BrowserAnnotation = {
    projectId, conversationId, tabId: randomUUID(), documentId: randomUUID(),
    url: 'https://example.test/guide', title: 'Guide', note: 'Added after migration.',
  };
  const usage = { input: 5, output: 3, cacheRead: 2, cacheWrite: 0 };
  let newTurnId: string;
  const migrated = new Store(filename);
  try {
    const snapshot = migrated.snapshot(conversationId);
    assert.deepEqual(snapshot.turns, [{
      id: legacyTurnId, conversationId, message: originalMessage, text: originalText, status: 'succeeded', error: null, mode: 'work', historySeq: 17,
    }]);
    assert.equal(snapshot.watermark, 17);
    assert.deepEqual(migrated.enqueue(conversationId, 'legacy-request', originalMessage, []), { turn: snapshot.turns[0] });
    assert.throws(() => migrated.enqueue(conversationId, 'legacy-request', originalMessage, [annotation]), /requestId/i);
    assert.equal(migrated.snapshot(conversationId).watermark, 17);

    const { turn } = migrated.enqueue(conversationId, 'new-request', 'Follow-up', [annotation]);
    newTurnId = turn.id;
    assert.deepEqual(turn.annotations, [annotation]);
    assert.equal('activity' in turn, false);
    migrated.state(newTurnId, 'running');
    migrated.recordActivity(newTurnId, { kind: 'usage', ...usage });
    migrated.state(newTurnId, 'succeeded');
  } finally {
    migrated.close();
  }

  const reopened = new Store(filename);
  const raw = new DatabaseSync(filename, { readOnly: true });
  try {
    assert.equal(raw.prepare('PRAGMA user_version').get()?.user_version, CORE_SCHEMA_VERSION);
    assert.equal(reopened.turn(legacyTurnId).text, originalText);
    assert.equal('annotations' in reopened.turn(legacyTurnId), false);
    assert.equal('activity' in reopened.turn(legacyTurnId), false);
    assert.deepEqual(reopened.turn(newTurnId).annotations, [annotation]);
    assert.deepEqual(reopened.turn(newTurnId).activity, { tools: [], usage });
  } finally {
    raw.close();
    reopened.close();
  }
});

test('annotation commands deduplicate identical content and preserve only their public fields', (t) => {
  const filename = fixture(t);
  const store = new Store(filename);
  let turnId: string;
  let annotation: BrowserAnnotation;
  try {
    const { id: projectId } = store.project('sample-project', 'Sample');
    const { id: conversationId } = store.newConversation(projectId);
    annotation = {
      projectId, conversationId, tabId: randomUUID(), documentId: randomUUID(),
      url: 'https://example.test/guide', title: 'Guide', note: 'Read this section.', quote: 'Quoted text.',
    };
    const provided = { ...annotation, raw: privateToolData };
    const created = store.enqueue(conversationId, 'annotated', 'Review the guide', [provided]);
    turnId = created.turn.id;
    assert.deepEqual(created.event?.turn.annotations, [annotation]);

    const { note, quote, ...context } = annotation;
    const reordered = { note, quote, ...context };
    const repeated = store.enqueue(conversationId, 'annotated', 'Review the guide', [reordered]);
    assert.equal(repeated.turn.id, turnId);
    assert.equal(repeated.event, undefined);
    assert.throws(() => store.enqueue(conversationId, 'annotated', 'Review the guide', [{ ...annotation, note: 'Changed note.' }]), /requestId/i);
    assert.throws(() => store.enqueue(conversationId, 'annotated', 'Review the guide'), /requestId/i);
    const plain = store.enqueue(conversationId, 'plain', 'Ordinary message');
    assert.equal(store.enqueue(conversationId, 'plain', 'Ordinary message', []).turn.id, plain.turn.id);
    assert.equal(store.snapshot().turns.length, 2);
  } finally {
    store.close();
  }

  const reopened = new Store(filename);
  try {
    assert.deepEqual(reopened.turn(turnId).annotations, [annotation]);
  } finally {
    reopened.close();
  }
});

test('upgrades the browser-control v4 schema without changing persisted chat activity or deduplication', t => {
  const filename = fixture(t);
  const old = new Store(filename);
  const project = old.project('project-v4', 'Project v4');
  const chat = old.newConversation(project.id);
  const annotation = { ...inputRequest(project.id, chat.id, 'click').target, projectId: project.id,
    conversationId: chat.id, url: 'https://example.test/guide', title: 'Guide', note: 'Legacy note' };
  const original = old.enqueue(chat.id, 'legacy', 'Restore the annotation', [annotation]).turn;
  old.state(original.id, 'running');
  old.intent(original.id); // An original v4-dispatched turn definitely used Work.
  old.recordActivity(original.id, { kind: 'usage', input: 5, output: 3, cacheRead: 0, cacheWrite: 0 });
  old.state(original.id, 'succeeded');
  const previous = old.snapshot();
  const expected = { ...previous, turns: previous.turns.map(({ feed: _feed, ...turn }) => turn) };
  old.close();

  const legacy = new DatabaseSync(filename);
  try {
    legacy.exec(`
      ${dropChatGroupSchema}
      DROP TABLE artifacts; DROP TABLE artifact_blobs;
        DROP TABLE mcp_invocations; DROP TABLE mcp_grants;
      DROP TABLE workflow_check_executions; DROP TABLE workflow_check_authorizations;
      DROP INDEX workflow_check_run_approval; ALTER TABLE workflow_runs DROP COLUMN check_approval_id;
      DROP TABLE human_questions;
      ALTER TABLE workflow_activations DROP COLUMN superseded_by_rework_id;
      DROP TABLE workflow_reworks;
      DROP TABLE workflow_comments;
      DROP TABLE IF EXISTS project_file_reverts;
      DROP TABLE conversation_forks;
      DROP TABLE workflow_run_controls;
      DROP TABLE workflow_approvals;
      DROP TABLE workflow_attempts;
      DROP TABLE workflow_activations;
      ALTER TABLE conversations DROP COLUMN managed_workflow_run_id;
      ALTER TABLE turns DROP COLUMN file_attachments;
      DROP TABLE workflow_runs;
      DROP TABLE workflow_revisions;
      DROP TABLE workflow_definitions;
      ALTER TABLE conversations DROP COLUMN config;
      ALTER TABLE conversations DROP COLUMN applied_config;
      ALTER TABLE conversations DROP COLUMN runtime_fence;
      DROP INDEX turn_input_pending;
      ALTER TABLE turns DROP COLUMN operation;
      ALTER TABLE turns DROP COLUMN target_turn_id;
      ALTER TABLE turns DROP COLUMN input_mode;
      PRAGMA user_version = 4;
    `);
  } finally { legacy.close(); }

  const migrated = new Store(filename);
  try {
    assert.deepEqual(migrated.snapshot(), expected);
    assert.deepEqual(migrated.enqueue(chat.id, 'legacy', 'Restore the annotation', [annotation]), { turn: expected.turns[0] });
  } finally { migrated.close(); }
});

test('activity persists outcomes, an indicator without private thinking content, and cumulative usage', (t) => {
  const filename = fixture(t);
  const store = new Store(filename);
  let turnId: string;
  const usage = { input: 20, output: 9, cacheRead: 4, cacheWrite: 5 };
  try {
    const { id: projectId } = store.project('sample-project', 'Sample');
    const { id: conversationId } = store.newConversation(projectId);
    turnId = store.enqueue(conversationId, 'activity', 'Prompt').turn.id;
    store.state(turnId, 'running');
    const tool = { kind: 'tool', id: 'tool-1', name: 'read', status: 'running', raw: privateToolData } as const;
    const start = store.recordActivity(turnId, tool);
    assert.deepEqual(start?.turn.activity?.tools, [{ id: 'tool-1', name: 'read', status: 'running' }]);
    store.recordActivity(turnId, { ...tool, status: 'succeeded' });
    store.recordActivity(turnId, { kind: 'tool', id: 'tool-2', name: 'grep', status: 'failed' });
    store.recordActivity(turnId, { kind: 'usage', input: 10, output: 5, cacheRead: 1, cacheWrite: 2 });
    store.recordActivity(turnId, { kind: 'usage', ...usage });
    const unknownWireData = { kind: 'thinking', delta: 'PRIVATE_THINKING_FIXTURE' } as const;
    store.recordActivity(turnId, unknownWireData);
    const watermark = store.snapshot().watermark;
    assert.equal(store.recordActivity(turnId, unknownWireData), undefined);
    assert.equal(store.snapshot().watermark, watermark);
    store.state(turnId, 'succeeded');
  } finally {
    store.close();
  }

  const reopened = new Store(filename);
  const raw = new DatabaseSync(filename, { readOnly: true });
  try {
    assert.deepEqual(reopened.turn(turnId).activity, {
      tools: [{ id: 'tool-1', name: 'read', status: 'succeeded' }, { id: 'tool-2', name: 'grep', status: 'failed' }],
      usage,
      thinkingObserved: true,
    });
    const persisted = raw.prepare('SELECT activity FROM turns WHERE id = ?').get(turnId);
    const events = raw.prepare("SELECT data FROM events WHERE type = 'turn.activity' ORDER BY seq").all();
    assert.doesNotMatch(JSON.stringify({ persisted, events }), /PRIVATE_TOOL_RESULT_FIXTURE|PRIVATE_THINKING_FIXTURE/);
    assert.deepEqual(events.map(row => JSON.parse(String(row.data))), [
      { kind: 'tool' }, { kind: 'tool' }, { kind: 'tool' }, { kind: 'usage' }, { kind: 'usage' }, { kind: 'thinking' },
    ]);
  } finally {
    raw.close();
    reopened.close();
  }
});

test('browser audit authorizes dispatch once and preserves the recorded terminal outcome', (t) => {
  const filename = fixture(t);
  const store = new Store(filename);
  const raw = new DatabaseSync(filename, { readOnly: true });
  try {
    const { id: projectId } = store.project('sample-project', 'Sample');
    const { id: conversationId } = store.newConversation(projectId);
    const { turn } = store.enqueue(conversationId, 'input', 'Type into the fixture');
    const fill = inputRequest(projectId, conversationId, 'fill');
    store.browserIntent(turn.id, fill);
    assert.throws(() => store.browserIntent(turn.id, fill), /unique/i);
    assert.equal(store.browserDispatch(fill.actionId, randomUUID()), false);
    assert.equal(store.browserDispatch(fill.actionId, turn.id), true);
    assert.equal(store.browserDispatch(fill.actionId, turn.id), false);
    assert.equal(store.browserOutcome(fill.actionId, 'applied'), 'applied');
    assert.equal(store.browserOutcome(fill.actionId, 'stale_ref'), 'applied');

    const stale = inputRequest(projectId, conversationId, 'click');
    store.browserIntent(turn.id, stale);
    assert.equal(store.browserOutcome(stale.actionId, 'stale_ref'), 'stale_ref');
    assert.equal(store.browserDispatch(stale.actionId, turn.id), false);
    assert.equal(store.browserOutcome(stale.actionId), 'stale_ref');

    const navigation: BrowserInputRequest = { type: 'input', projectId, conversationId, actionId: randomUUID(),
      target: { tabId: randomUUID(), documentId: randomUUID() },
      operation: { kind: 'navigate', url: 'https://example.test/next' } };
    store.browserIntent(turn.id, navigation);
    assert.equal(store.browserOutcome(navigation.actionId, 'applied'), 'rejected');
    assert.equal(store.browserDispatch(navigation.actionId, turn.id), false);

    const lost = { ...navigation, actionId: randomUUID() };
    store.browserIntent(turn.id, lost);
    assert.equal(store.browserDispatch(lost.actionId, turn.id), true);
    assert.equal(store.browserOutcome(lost.actionId), 'unknown');
    assert.equal(store.browserOutcome(lost.actionId, 'applied'), 'unknown');
    assert.equal(store.browserDispatch(lost.actionId, turn.id), false);

    const row = raw.prepare('SELECT * FROM browser_actions WHERE id = ?').get(fill.actionId);
    const hash = createHash('sha256').update(JSON.stringify({ target: fill.target, operation: fill.operation })).digest('hex');
    assert.deepEqual({ ...row }, {
      id: fill.actionId, turn_id: turn.id, kind: 'fill', document_id: fill.target.documentId, argument_hash: hash, state: 'applied',
    });
    assert.doesNotMatch(JSON.stringify(row), /PRIVATE_BROWSER_FILL_FIXTURE/);
  } finally {
    raw.close();
    store.close();
  }
});

for (const version of [26, 27]) test(`v28 preserves browser journal v${version} and records native pointer actions`, t => {
  const filename = fixture(t);
  const original = new Store(filename);
  const { id: projectId } = original.project('sample-project', 'Sample');
  const { id: conversationId } = original.newConversation(projectId);
  const { turn } = original.enqueue(conversationId, 'native-input', 'Use the browser fixture');
  original.close();

  const legacy = new DatabaseSync(filename);
  const rows = (db: DatabaseSync) => db.prepare('SELECT rowid, * FROM browser_actions ORDER BY rowid').all();
  let before: ReturnType<typeof rows>;
  try {
    legacy.exec(`
      ${dropChatModeSchema}
      DROP TABLE browser_actions;
      CREATE TABLE browser_actions (
        id TEXT PRIMARY KEY NOT NULL,
        turn_id TEXT NOT NULL REFERENCES turns(id),
        kind TEXT NOT NULL CHECK (kind IN ('click','fill','navigate','tab-new','tab-select','tab-close'${version === 27 ? ",'press','scroll'" : ''})),
        document_id TEXT NOT NULL,
        argument_hash TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending','dispatched','applied','rejected','stale_ref','unknown'))
      );
      PRAGMA user_version = ${version};
    `);
    const insert = legacy.prepare('INSERT INTO browser_actions (rowid,id,turn_id,kind,document_id,argument_hash,state) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const savedActions = [
      ['click', 'pending'], ['fill', 'dispatched'], ['navigate', 'applied'],
      ['tab-new', 'rejected'], ['tab-select', 'stale_ref'], ['tab-close', 'unknown'],
    ];
    if (version === 27) savedActions.push(['press', 'applied'], ['scroll', 'unknown']);
    savedActions.forEach(([kind, state], index) => {
      insert.run(11 + index * 7, randomUUID(), turn.id, kind, randomUUID(), 'a'.repeat(64), state);
    });
    before = rows(legacy);
  } finally { legacy.close(); }

  const migrated = new Store(filename);
  const raw = new DatabaseSync(filename, { readOnly: true });
  try {
    assert.equal(raw.prepare('PRAGMA user_version').get()?.user_version, CORE_SCHEMA_VERSION);
    assert.deepEqual(rows(raw), before);
    assert.deepEqual(raw.prepare('PRAGMA foreign_key_check').all(), []);
    const target = { tabId: randomUUID(), documentId: randomUUID() };
    const common = { type: 'input', projectId, conversationId } as const;
    const screenshotTarget = { ...target, screenshotId: randomUUID() };
    const actions = [
      { ...common, actionId: randomUUID(), target: { ...target, snapshotId: randomUUID(), ref: 'e1' }, operation: { kind: 'press', key: 'Enter' } },
      { ...common, actionId: randomUUID(), target, operation: { kind: 'scroll', deltaY: 400 } },
      { ...common, actionId: randomUUID(), target: screenshotTarget, operation: { kind: 'click-at', x: 8, y: 12 } },
      { ...common, actionId: randomUUID(), target: screenshotTarget, operation: { kind: 'drag', points: [{ x: 8, y: 12 }, { x: 18, y: 22 }] } },
    ] satisfies BrowserInputRequest[];
    for (const action of actions) {
      migrated.browserIntent(turn.id, action);
      assert.equal(migrated.browserDispatch(action.actionId, turn.id), true);
      assert.equal(migrated.browserOutcome(action.actionId, 'applied'), 'applied');
    }
    assert.deepEqual(rows(raw).slice(-4).map(row => [row.kind, row.state]), [
      ['press', 'applied'], ['scroll', 'applied'], ['click-at', 'applied'], ['drag', 'applied'],
    ]);
  } finally {
    raw.close();
    migrated.close();
  }
});

test('abrupt process termination rejects pending actions and leaves dispatched actions unknown', { timeout: 10_000 }, async (t) => {
  const filename = fixture(t);
  const store = new Store(filename);
  let turnId: string;
  let pending: BrowserInputRequest;
  let dispatched: BrowserInputRequest;
  try {
    const { id: projectId } = store.project('sample-project', 'Sample');
    const { id: conversationId } = store.newConversation(projectId);
    turnId = store.enqueue(conversationId, 'input', 'Review fixture').turn.id;
    pending = inputRequest(projectId, conversationId, 'click');
    dispatched = inputRequest(projectId, conversationId, 'fill');
  } finally {
    store.close();
  }

  const worker = `
    const [modulePath, filename, turnId, actions] = process.argv.slice(1);
    const { Store } = await import(modulePath);
    const store = new Store(filename);
    const [pending, dispatched] = JSON.parse(actions);
    store.state(turnId, 'running');
    store.intent(turnId);
    store.browserIntent(turnId, pending);
    store.browserIntent(turnId, dispatched);
    if (!store.browserDispatch(dispatched.actionId, turnId)) throw new Error('Fixture did not dispatch');
    process.send('ready');
    setInterval(() => undefined, 1000);
  `;
  const source = __filename.endsWith('.ts');
  const loader = pathToFileURL(join(__dirname, '../../scripts/runtime/source-loader.mjs')).href;
  const storeModule = pathToFileURL(join(__dirname, '../../packages/core', source ? 'store.ts' : 'store.js')).href;
  const child = spawn(process.execPath, [...(source ? ['--disable-warning=ExperimentalWarning', '--import', loader] : []),
    '--input-type=module', '-e', worker, storeModule, filename, turnId, JSON.stringify([pending, dispatched])], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true,
  });
  const exited = once(child, 'close');
  try {
    const ready = await Promise.race([
      once(child, 'message', { signal: AbortSignal.timeout(5000) }).then(([message]) => message),
      exited.then(() => { throw new Error('Fixture terminated before the SQLite writes completed.'); }),
    ]);
    assert.equal(ready, 'ready');
    assert.ok(child.kill('SIGKILL'));
    await exited;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  }

  const recovered = new Store(filename);
  const raw = new DatabaseSync(filename, { readOnly: true });
  try {
    recovered.recover(unknownOutcome);
    assert.equal(recovered.turn(turnId).status, 'interrupted');
    assert.equal(recovered.turn(turnId).error, unknownOutcome);
    const state = raw.prepare('SELECT state FROM browser_actions WHERE id = ?');
    assert.equal(state.get(pending.actionId)?.state, 'rejected');
    assert.equal(state.get(dispatched.actionId)?.state, 'unknown');
    assert.equal(recovered.browserDispatch(dispatched.actionId, turnId), false);
    assert.equal(recovered.browserOutcome(dispatched.actionId, 'applied'), 'unknown');
    const watermark = recovered.snapshot().watermark;
    recovered.recover(unknownOutcome);
    assert.equal(recovered.snapshot().watermark, watermark);
  } finally {
    raw.close();
    recovered.close();
  }
});
