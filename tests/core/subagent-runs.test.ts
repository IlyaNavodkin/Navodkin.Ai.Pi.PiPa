import assert from 'node:assert/strict';
import { createHash,randomUUID } from 'node:crypto';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../packages/core/store';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { TurnEvent } from '../../packages/contracts';
import { isSubagentInvocation, isSubagentScope, isSubagentTaskArgs, MAX_SUBAGENT_TASK_LENGTH, SUBAGENT_CAPABILITY,
  type SubagentInvocation, type SubagentScope } from '../../packages/contracts/subagent';
import { migrateParallelSubagents, migrateSubagentRuns, SubagentRuns } from '../../packages/core/subagent-runs';

const task = '  Проверь вкладку по локальным файлам.\r\nСохрани точный текст.\n';

function fixture(t: TestContext, legacy = false) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`PRAGMA foreign_keys = ON;
    PRAGMA user_version = 22;
    CREATE TABLE projects (id TEXT PRIMARY KEY);
    CREATE TABLE agent_revisions (id TEXT PRIMARY KEY, settings TEXT NOT NULL CHECK (json_valid(settings)));
    CREATE TABLE conversations (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
      agent_revision_id TEXT REFERENCES agent_revisions(id), managed_workflow_run_id TEXT, runtime_fence TEXT);
    CREATE TABLE turns (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id), message TEXT NOT NULL,
      status TEXT NOT NULL, dispatched INTEGER NOT NULL, input_mode TEXT, operation TEXT);`);
  migrateSubagentRuns(db);
  if (!legacy) migrateParallelSubagents(db);

  const projectId = randomUUID();
  const foreignProjectId = randomUUID();
  const capable = randomUUID();
  const unavailable = randomUUID();
  const malformed = randomUUID();
  db.prepare('INSERT INTO projects VALUES (?), (?)').run(projectId, foreignProjectId);
  const addAgent = db.prepare('INSERT INTO agent_revisions VALUES (?, ?)');
  addAgent.run(capable, JSON.stringify({ piTools: ['read', SUBAGENT_CAPABILITY] }));
  addAgent.run(unavailable, JSON.stringify({ piTools: ['read'] }));
  addAgent.run(malformed, JSON.stringify({ piTools: SUBAGENT_CAPABILITY }));
  const runs = new SubagentRuns(db, operation => {
    db.exec('BEGIN IMMEDIATE');
    try { const result = operation(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  });

  function parent(options: { agentId?: string; status?: string; dispatched?: boolean; managed?: boolean;
    inputMode?: string; operation?: string; fence?: string } = {}): SubagentScope {
    const parentConversationId = randomUUID();
    const parentTurnId = randomUUID();
    db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?, ?)').run(parentConversationId, projectId,
      options.agentId ?? capable, options.managed ? randomUUID() : null, options.fence ?? null);
    db.prepare('INSERT INTO turns VALUES (?, ?, ?, ?, ?, ?, ?)').run(parentTurnId, parentConversationId, 'parent-message',
      options.status ?? 'running', options.dispatched === false ? 0 : 1, options.inputMode ?? null, options.operation ?? null);
    return { projectId, parentConversationId, parentTurnId };
  }

  function createChild(request: SubagentInvocation, childProjectId = request.projectId): TurnEvent {
    assert.ok(db.isTransaction);
    const conversation = { id: randomUUID(), projectId: childProjectId, title: 'Подагент' };
    db.prepare('INSERT INTO conversations VALUES (?, ?, NULL, NULL, NULL)').run(conversation.id, childProjectId);
    const turn = { id: randomUUID(), conversationId: conversation.id, message: request.task, text: '', status: 'queued' as const, error: null };
    db.prepare("INSERT INTO turns VALUES (?, ?, ?, 'queued', 0, NULL, NULL)").run(turn.id, conversation.id, request.task);
    return { type: 'turn', seq: 1, turn, conversation };
  }

  return { db, runs, parent, createChild, capable, unavailable, malformed, projectId, foreignProjectId };
}

function invocation(scope: SubagentScope): SubagentInvocation {
  return { ...scope, toolCallId: 'provider-tool-call-1', task };
}

test('validates exact argument shape, scope and bounded task text', t => {
  const { parent } = fixture(t);
  const scope = parent();
  assert.ok(isSubagentTaskArgs({ task }));
  assert.ok(isSubagentScope(scope));
  assert.ok(isSubagentInvocation(invocation(scope)));
  for (const invalid of [{ task: ' ' }, { task: 'x'.repeat(MAX_SUBAGENT_TASK_LENGTH + 1) }, { task: 'x\0y' },
    { task: '\ud800' }, { task, projectId: scope.projectId }, [], undefined]) assert.equal(isSubagentTaskArgs(invalid), false);
  assert.equal(isSubagentScope({ ...scope, parentTurnId: '..' }), false);
  assert.equal(isSubagentInvocation({ ...invocation(scope), toolCallId: 'x'.repeat(257) }), false);
});

test('atomic child creation records only scoped identity and exact same call replay', t => {
  const { db, runs, parent, createChild, foreignProjectId } = fixture(t);
  assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 23);
  const scope = parent();
  const request = invocation(scope);
  const created = runs.start(request, createChild);
  assert.equal(created.kind, 'created');
  const { run, event } = created;
  assert.equal(event.turn.message, task);
  assert.equal(event.turn.id, run.childTurnId);
  assert.equal(event.turn.conversationId, run.childConversationId);
  assert.deepEqual(runs.get(scope), run);
  assert.deepEqual(runs.forChild(scope.projectId, run.childConversationId), run);
  assert.equal(runs.forChild(foreignProjectId, run.childConversationId), undefined);
  assert.equal(runs.get({ ...scope, projectId: foreignProjectId }), undefined);
  assert.equal('task' in run || 'taskHash' in run || 'toolCallId' in run, false);
  assert.equal(runs.isManagedChild(run.childConversationId), true);
  db.prepare("UPDATE turns SET status = 'succeeded' WHERE id = ?").run(run.childTurnId);
  assert.deepEqual(runs.start(request, () => assert.fail('Duplicate child creation')), { kind: 'replayed', run: { ...run, status: 'succeeded' } });
  assert.deepEqual(runs.start({ ...request, task: task + ' ' }, () => assert.fail('Conflicting child creation')), { kind: 'rejected', reason: 'conflict' });
  assert.equal(db.prepare('SELECT count(*) AS total FROM subagent_runs').get()?.total, 1);
});

test('requires a dispatched ordinary parent with a pinned array capability and no runtime fence', t => {
  const { runs, parent, unavailable, malformed, foreignProjectId } = fixture(t);
  const scopes = [
    parent({ status: 'queued' }), parent({ dispatched: false }), parent({ status: 'cancelling' }), parent({ agentId: unavailable }),
    parent({ agentId: malformed }), parent({ managed: true }), parent({ inputMode: 'steer' }), parent({ operation: 'compact' }),
    parent({ fence: 'blocked' }), { ...parent(), projectId: foreignProjectId },
  ];
  for (const scope of scopes) {
    assert.deepEqual(runs.start(invocation(scope), () => assert.fail('Inactive parent created a child')),
      { kind: 'rejected', reason: 'inactive' });
  }
});

test('migrates a previous run and scopes the optional published maximum to each turn', t => {
  const { db, runs, parent, createChild, capable } = fixture(t,true);
  const request = invocation(parent());
  const first = runs.start(request,createChild);
  assert.equal(first.kind,'created');
  migrateParallelSubagents(db);
  assert.deepEqual(runs.forChild(request.projectId,first.run.childConversationId),first.run);
  assert.equal(runs.start(request,createChild).kind,'replayed');
  for(let i=2;i<=12;i++) assert.equal(runs.start({...request,toolCallId:'call-'+i},createChild).kind,'created');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  db.prepare("UPDATE agent_revisions SET settings=json_set(settings,'$.maxSubagents',1) WHERE id=?").run(capable);
  const limited=invocation(parent());
  assert.equal(runs.start(limited,createChild).kind,'created');
  assert.equal(runs.start(limited,createChild).kind,'replayed');
  assert.deepEqual(runs.start({...limited,toolCallId:'new'},createChild),{kind:'rejected',reason:'capacity'});
  assert.equal(runs.start(invocation(parent()),createChild).kind,'created');
});

test('allows independent children without a profile limit and prevents recursive delegation', t => {
  const { db, runs, parent, createChild, capable } = fixture(t);
  const first = runs.start(invocation(parent()), createChild);
  const second = runs.start(invocation(parent()), createChild);
  assert.equal(first.kind, 'created');
  assert.equal(second.kind, 'created');
  const third = invocation(parent());
  assert.equal(runs.queuedForRecovery().length, 2);
  db.prepare("UPDATE turns SET dispatched = 1, status = 'running' WHERE id = ?").run(first.run.childTurnId);
  db.prepare("UPDATE turns SET dispatched = 1, status = 'cancelling' WHERE id = ?").run(second.run.childTurnId);
  db.prepare('UPDATE conversations SET agent_revision_id = ? WHERE id = ?').run(capable, first.run.childConversationId);
  const nested = { projectId: first.run.projectId, parentConversationId: first.run.childConversationId, parentTurnId: first.run.childTurnId };
  assert.deepEqual(runs.start(invocation(nested), () => assert.fail('Nested child created')), { kind: 'rejected', reason: 'inactive' });

  assert.deepEqual(runs.queuedForRecovery(), []);
  db.prepare("UPDATE turns SET status = 'interrupted' WHERE id = ?").run(second.run.childTurnId);
  db.prepare("UPDATE conversations SET runtime_fence = 'blocked' WHERE id IN (?, ?)")
    .run(first.run.childConversationId, second.run.childConversationId);

  db.prepare('UPDATE conversations SET runtime_fence = NULL WHERE id = ?').run(second.run.childConversationId);
  const thirdRun = runs.start(third, createChild);
  assert.equal(thirdRun.kind, 'created');
  assert.deepEqual(new SubagentRuns(db, operation => operation()).queuedForRecovery(), [
    { conversationId: thirdRun.run.childConversationId, turnId: thirdRun.run.childTurnId },
  ]);
  assert.equal(runs.get(first.run)?.status, 'running');
  assert.equal(runs.get(second.run)?.status, 'interrupted');
});

test('invalid child event or foreign child enqueue rolls back without consuming the parent call', t => {
  const { db, runs, parent, createChild, foreignProjectId } = fixture(t);
  const request = invocation(parent());
  assert.throws(() => runs.start(request, command => createChild(command, foreignProjectId)), /Invalid subagent child enqueue/);
  assert.throws(() => runs.start(request, command => {
    const event = createChild(command);
    db.prepare("UPDATE turns SET status = 'running' WHERE id = ?").run(event.turn.id);
    return event;
  }), /Invalid subagent child enqueue/);
  assert.throws(() => runs.start(request, command => createChild({ ...command, task: 'Другой ввод' })), /Invalid subagent child enqueue/);
  assert.equal(db.prepare('SELECT count(*) AS total FROM conversations').get()?.total, 1);
  assert.equal(db.prepare('SELECT count(*) AS total FROM turns').get()?.total, 1);
  assert.equal(runs.get(request), undefined);
  assert.equal(runs.start(request, createChild).kind, 'created');
});

test('Store commits each child link with its actual scoped row; Ask cannot bind and replays do not duplicate', t => {
  const dir=mkdtempSync(join(tmpdir(),'pipa-child-feed-'));
  const db=join(dir,'state.sqlite');
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:3}));
  let store=new Store(db);
  try {
    const project=store.project(dir,'Fixture'),agentId=randomUUID();
    const draft=store.saveAgent(agentId,0,{name:'Delegation fixture',description:'',avatar:'grid',avatarTone:'dusk',
      model:'default',thinking:'default',instructions:'',piTools:['read','subagent'],mcpTools:[]});
    const revision=store.publishAgent(agentId,draft.draftVersion).revisions[0];
    const parent=store.newConversation(project.id,revision.id);
    const scope=(id:string)=>{
      const turn=store.enqueue(id,randomUUID(),'parent message').turn;
      store.state(turn.id,'running');store.intent(turn.id);
      return {projectId:project.id,parentConversationId:id,parentTurnId:turn.id,toolCallId:'fixture-call-1',task:'Review a fixture'};
    };
    const request=scope(parent.id);
    assert.equal(store.startSubagent({...request,projectId:randomUUID()}).kind,'rejected');
    assert.ok(!store.turn(request.parentTurnId).feed?.some(e=>e.kind==='child'));
    const created=store.startSubagent(request);
    assert.equal(created.kind,'created');
    if(created.kind!=='created')return;
    const expected={kind:'child',seq:created.parentEvent?.seq,callKey:createHash('sha256').update(request.toolCallId).digest('hex'),
      projectId:project.id,conversationId:created.run.childConversationId,turnId:created.run.childTurnId};
    const child=store.conversation(created.run.childConversationId);
    assert.equal(child.managedSubagentId,created.run.id);
    assert.equal(child.projectId,project.id);
    assert.deepEqual(created.parentEvent?.turn.feed?.filter(e=>e.kind==='child'),[expected]);
    assert.equal(store.turn(created.run.childTurnId).status,'queued');
    assert.equal(store.startSubagent(request).kind,'replayed');
    assert.equal(store.startSubagent({...request,toolCallId:'another-call'}).kind,'created');
    const ask=store.newConversation(project.id,revision.id);
    store.setConversationMode(ask.id,0,'ask');
    const restricted=scope(ask.id);
    assert.throws(()=>store.startSubagent(restricted),/Ask/);
    assert.equal(store.turn(restricted.parentTurnId).feed?.some(e=>e.kind==='child'),false);
    assert.equal(store.snapshot().conversations.filter(c=>c.managedSubagentId).length,2);
    const links=store.turn(request.parentTurnId).feed?.filter(e=>e.kind==='child');
    assert.equal(links?.length,2);
    assert.deepEqual(links?.[0],expected);
    store.close();store=new Store(db);
    assert.deepEqual(store.snapshot(parent.id).turns[0].feed?.filter(e=>e.kind==='child'),links);
  } finally {store.close();}
});
