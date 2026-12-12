import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { MAX_WORKFLOW_RESULT_LENGTH, validateWorkflowAgentResult } from '../../packages/core/workflow-result';
import { migrateWorkflowResultResolutions, workflowResultEvidenceHash, WorkflowResultResolutions,
  type WorkflowResultResolutionCommand, type WorkflowResultResolutionScope } from '../../packages/core/workflow-result-resolutions';

const rawText = '{"verdict":"FAIL",';
const correctedText = JSON.stringify({ verdict: 'FAIL', summary: 'Локальная проверка выявила ошибку.', findings: [], artifacts: [] });

function transaction<Value>(db: DatabaseSync, operation: () => Value): Value {
  db.exec('BEGIN IMMEDIATE');
  try { const result = operation(); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`PRAGMA foreign_keys = ON;
    PRAGMA user_version = 21;
    CREATE TABLE workflow_runs (id TEXT PRIMARY KEY NOT NULL, control_version INTEGER NOT NULL);
    CREATE TABLE workflow_activations (
      id TEXT PRIMARY KEY NOT NULL, run_id TEXT NOT NULL REFERENCES workflow_runs(id), kind TEXT NOT NULL, superseded_by_rework_id TEXT
    );
    CREATE TABLE turns (id TEXT PRIMARY KEY NOT NULL, status TEXT NOT NULL, text TEXT NOT NULL);
    CREATE TABLE workflow_attempts (
      activation_id TEXT NOT NULL REFERENCES workflow_activations(id), number INTEGER NOT NULL,
      turn_id TEXT NOT NULL UNIQUE REFERENCES turns(id), PRIMARY KEY (activation_id, number)
    );`);
  transaction(db, () => migrateWorkflowResultResolutions(db));
  const resolutions = new WorkflowResultResolutions(db);

  function addAttempt(activationId: string, number: number, status: string, text: string) {
    const turnId = randomUUID();
    db.prepare('INSERT INTO turns VALUES (?, ?, ?)').run(turnId, status, text);
    db.prepare('INSERT INTO workflow_attempts VALUES (?, ?, ?)').run(activationId, number, turnId);
    return turnId;
  }

  function seed(text = rawText, status = 'succeeded'): WorkflowResultResolutionScope {
    const runId = randomUUID();
    const activationId = randomUUID();
    db.prepare('INSERT INTO workflow_runs VALUES (?, 1)').run(runId);
    db.prepare("INSERT INTO workflow_activations VALUES (?, ?, 'agent', NULL)").run(activationId, runId);
    return { runId, activationId, turnId: addAttempt(activationId, 1, status, text) };
  }

  return { db, resolutions, addAttempt, seed, append: (command: WorkflowResultResolutionCommand) =>
    transaction(db, () => resolutions.append(command)) };
}

function correct(scope: WorkflowResultResolutionScope): Extract<WorkflowResultResolutionCommand, { kind: 'correct' }> {
  return { ...scope, requestId: randomUUID(), expectedVersion: 1,
    evidenceHash: workflowResultEvidenceHash(scope, 'verdict', rawText), kind: 'correct', text: correctedText };
}

function partial(scope: WorkflowResultResolutionScope): Extract<WorkflowResultResolutionCommand, { kind: 'accept_partial' }> {
  return { ...scope, requestId: randomUUID(), expectedVersion: 2,
    evidenceHash: workflowResultEvidenceHash(scope, 'verdict', correctedText), kind: 'accept_partial' };
}

test('v22 adds a journal; correcting a settled result and accepting a FAIL remain separate records', t => {
  const { db, resolutions, seed, append } = fixture(t);
  assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 22);
  const scope = seed();
  assert.equal(resolutions.effectiveText(scope, rawText), rawText);
  assert.equal(validateWorkflowAgentResult('verdict', rawText).ok, false);
  const correction = correct(scope);
  const fixed = append(correction);
  assert.deepEqual(resolutions.replay(correction), fixed);
  assert.equal(resolutions.effectiveText(scope, rawText), correctedText);
  assert.deepEqual(validateWorkflowAgentResult('verdict', correctedText), { ok: true, result: { format: 'verdict', value: JSON.parse(correctedText) } });
  assert.equal(db.prepare('SELECT text FROM turns WHERE id = ?').get(scope.turnId)?.text, rawText);
  assert.equal(db.prepare('SELECT count(*) AS total FROM workflow_attempts').get()?.total, 1);
  db.prepare('UPDATE workflow_runs SET control_version = 2 WHERE id = ?').run(scope.runId);
  const decision = partial(scope);
  const confirmed = append(decision);
  assert.deepEqual(resolutions.find(scope, 'correct'), fixed);
  assert.deepEqual(resolutions.find(scope, 'accept_partial'), confirmed);
  assert.deepEqual(resolutions.list(scope.runId), [fixed, confirmed]);
  assert.equal(resolutions.effectiveText(scope, rawText), correctedText);
  assert.equal(db.prepare('SELECT text FROM turns WHERE id = ?').get(scope.turnId)?.text, rawText);
  assert.deepEqual(resolutions.replay(correction), fixed);
  assert.deepEqual(resolutions.replay(decision), confirmed);
  assert.doesNotMatch(JSON.stringify(confirmed), /summary|correctedText/);
});

test('one request may replay but changing kind, text, evidence, version or turn conflicts', t => {
  const { seed, append, resolutions } = fixture(t);
  const scope = seed();
  const command = correct(scope);
  assert.equal(resolutions.replay(command), undefined);
  const first = append(command);
  assert.deepEqual(append({ ...command }), first);
  for (const changed of [
    { ...command, expectedVersion: 2 }, { ...command, evidenceHash: 'a'.repeat(64) }, { ...command, text: correctedText + '\n' },
    { ...command, turnId: randomUUID() }, { ...partial(scope), requestId: command.requestId },
  ]) assert.throws(() => append(changed), /requestId/);
  assert.throws(() => append({ ...command, requestId: randomUUID() }), /решение/);
  assert.deepEqual(resolutions.list(scope.runId), [first]);
});

test('a resolution can only attach to the latest succeeded, unsuperseded agent attempt in the exact run', t => {
  const { db, seed, append, addAttempt, resolutions } = fixture(t);
  const scope = seed();
  const other = seed();
  const initial = correct(scope);
  const first = append(initial);
  const nextId = addAttempt(scope.activationId, 2, 'succeeded', '{');
  const latest = { ...scope, turnId: nextId };
  assert.equal(resolutions.effectiveText(latest, '{'), '{');
  assert.deepEqual(append(initial), first);
  assert.throws(() => append(partial(scope)), /Попытка/);
  assert.throws(() => append(correct({ ...latest, runId: other.runId })), /Попытка/);
  assert.throws(() => append(correct({ ...latest, activationId: other.activationId })), /Попытка/);
  const pending = seed(rawText, 'interrupted');
  assert.throws(() => append(correct(pending)), /Попытка/);
  db.prepare('UPDATE workflow_activations SET superseded_by_rework_id = ? WHERE id = ?').run(randomUUID(), other.activationId);
  assert.throws(() => append(correct(other)), /Попытка/);
  assert.equal(resolutions.list(other.runId).length, 0);
});

test('journal requires the caller transaction, bounds corrections, and rolls back with workflow projection', t => {
  const { db, seed, append, resolutions } = fixture(t);
  const scope = seed();
  const command = correct(scope);
  assert.throws(() => resolutions.append(command), /транзакц/i);
  for (const text of [' ', 'x'.repeat(MAX_WORKFLOW_RESULT_LENGTH + 1), 'text\x00tail', 'text\ud800']) {
    assert.throws(() => append({ ...command, text }), /результат/);
  }
  assert.throws(() => transaction(db, () => {
    resolutions.append(command);
    db.prepare('UPDATE workflow_runs SET control_version = 2 WHERE id = ?').run(scope.runId);
    throw new Error('test projection failed');
  }), /test projection failed/);
  assert.equal(resolutions.replay(command), undefined);
  assert.equal(db.prepare('SELECT control_version FROM workflow_runs WHERE id = ?').get(scope.runId)?.control_version, 1);
  const validFail = seed(correctedText);
  const accepted = append({ ...partial(validFail), expectedVersion: 1 });
  assert.throws(() => append(correct(validFail)), /решение/);
  assert.deepEqual(resolutions.list(validFail.runId), [accepted]);
});

test('evidence hashes bind output, format, run, activation and the exact attempt', t => {
  const { seed } = fixture(t);
  const scope = seed();
  const first = workflowResultEvidenceHash(scope, 'verdict', correctedText);
  assert.match(first, /^[a-f0-9]{64}$/);
  assert.equal(first, workflowResultEvidenceHash({ ...scope }, 'verdict', correctedText));
  assert.notEqual(first, workflowResultEvidenceHash(scope, 'json', correctedText));
  assert.notEqual(first, workflowResultEvidenceHash(scope, 'verdict', correctedText + '\n'));
  assert.notEqual(workflowResultEvidenceHash(scope, 'text', '\ud800'), workflowResultEvidenceHash(scope, 'text', '\ufffd'));
  for (const field of ['runId', 'activationId', 'turnId'] as const) {
    assert.notEqual(first, workflowResultEvidenceHash({ ...scope, [field]: randomUUID() }, 'verdict', correctedText));
  }
});
