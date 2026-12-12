import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { Worker } from 'node:worker_threads';
import { artifactBlobPath } from '../../packages/contracts/artifacts';
import { Artifacts } from '../../packages/core/artifacts';
import { createProfileBackup, ProfileBackupError, restoreProfileBackup, type ProfileBackupEntry } from '../../packages/core/profile-backup';
import { snapshotProfile, validateBackupStage } from '../../packages/core/profile-snapshot';
import { CORE_SCHEMA_VERSION, Store } from '../../packages/core/store';

function fixture(t: TestContext, prefix = 'pi-pa-artifact-backup-'): string {
  const tmp = realpathSync(tmpdir());
  const folder = mkdtempSync(join(tmp, prefix));
  t.after(() => {
    const resolved = realpathSync(folder);
    assert.equal(dirname(resolved), tmp);
    assert.ok(basename(resolved).startsWith(prefix));
    rmSync(resolved, { recursive: true, force: true, maxRetries: 3 });
  });
  return folder;
}

function hash(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function validateSnapshot(path: string, artifactEntries: ProfileBackupEntry[]): Promise<void> {
  const worker = new Worker(join(__dirname, '../../apps/desktop/main/validate-restored-profile.js'), {
    workerData: { path, currentVersion: CORE_SCHEMA_VERSION, artifactEntries },
  });
  try {
    const result = await new Promise<boolean>((resolve, reject) => {
      worker.once('message', value => { resolve(value === true); });
      worker.once('error', reject);
      worker.once('exit', () => { resolve(false); });
    });
    assert.equal(result, true);
  } finally { await worker.terminate(); }
}

function invalidBundle(error: unknown): boolean {
  return error instanceof ProfileBackupError && error.code === 'invalid_bundle';
}

async function setup(t: TestContext) {
  const profile = fixture(t);
  const projectRoot = join(profile, 'project');
  mkdirSync(projectRoot);
  const stage = await validateBackupStage(fixture(t, 'pi-pa-backup-stage-'));
  const sqlite = join(profile, 'state.sqlite');
  const store = new Store(sqlite);
  const project = store.project(projectRoot, 'Проект');
  const db = new DatabaseSync(sqlite);
  db.exec('PRAGMA foreign_keys = ON;');
  const artifacts = new Artifacts(db, profile, {
    projectRoot: () => projectRoot,
    validateScope() { assert.fail('Fixture only captures project artifacts'); },
    transaction(operation) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = operation();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  });
  return { artifacts, profile, stage, store, db, project, projectRoot };
}

test('snapshot and restore carry only registered exact artifacts, including empty files, beside the SQLite index', async t => {
  const { artifacts, profile, stage, store, db, project, projectRoot } = await setup(t);
  const chosen = new Map([
    ['report.json', Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from('{"данные":true}\r\n')])],
    ['binary.bin', Buffer.from([0, 0x7f, 0xff])],
    ['empty.txt', Buffer.alloc(0)],
  ]);
  try {
    for (const [name, bytes] of chosen) {
      writeFileSync(join(projectRoot, name), bytes);
      const stored = await artifacts.capture({
        type: 'artifact.capture', projectId: project.id, requestId: randomUUID(), segments: [name], expectedSha256: hash(bytes),
      });
      assert.equal(stored.status, 'stored');
    }
    writeFileSync(join(profile, artifactBlobPath(hash('orphan'))), 'orphan');
    writeFileSync(join(profile, '.pipa-workflow-check-authority'), 'profile-local');
    const snapshot = await snapshotProfile(profile, stage, store, artifacts);
    assert.equal(snapshot.schemaVersion, CORE_SCHEMA_VERSION);
  } finally { db.close(); store.close(); }
  const parent = fixture(t);
  const bundle = join(parent, 'backup');
  const restored = join(parent, 'restore');
  await assert.rejects(createProfileBackup(stage, join(parent, 'no-index-validator')), invalidBundle);
  const manifest = await createProfileBackup(stage, bundle, { validateSnapshot });
  assert.deepEqual(readdirSync(bundle).sort(), ['artifacts', 'manifest.json', 'state.sqlite']);
  const expected = [...chosen.values()].map(bytes => artifactBlobPath(hash(bytes))).sort();
  assert.deepEqual(manifest.files.filter(item => item.path.startsWith('artifacts/')).map(item => item.path), expected);
  assert.deepEqual(await restoreProfileBackup(bundle, restored, { validateSnapshot }), manifest);
  for (const bytes of chosen.values()) assert.deepEqual(readFileSync(join(restored, artifactBlobPath(hash(bytes)))), bytes);
  assert.deepEqual(readdirSync(restored).sort(), ['artifacts', 'state.sqlite']);
  const restoredDb = new DatabaseSync(join(restored, 'state.sqlite'), { readOnly: true });
  try {
    assert.equal(restoredDb.prepare('SELECT count(*) AS total FROM artifacts WHERE project_id = ?').get(project.id)?.total, 3);
  } finally { restoredDb.close(); }

  const removed = expected.find(path => path === artifactBlobPath(hash(Buffer.alloc(0))));
  assert.ok(removed);
  unlinkSync(join(bundle, removed));
  const shortened = { ...manifest, files: manifest.files.filter(entry => entry.path !== removed) };
  writeFileSync(join(bundle, 'manifest.json'), JSON.stringify(shortened));
  await assert.rejects(restoreProfileBackup(bundle, join(parent, 'missing-registered-blob'), { validateSnapshot }), invalidBundle);
  assert.deepEqual(readdirSync(parent).sort(), ['backup', 'restore']);
});

test('backup staging and manifest validation reject missing, unregistered or mistyped artifact bytes', async t => {
  const { artifacts, profile, stage, store, db, project, projectRoot } = await setup(t);
  const source = 'binary.bin';
  const binary = Buffer.from([0, 0xff]);
  writeFileSync(join(projectRoot, source), binary);
  try {
    const stored = await artifacts.capture({
      type: 'artifact.capture', projectId: project.id, requestId: randomUUID(), segments: [source], expectedSha256: hash(binary),
    });
    assert.equal(stored.status, 'stored');
    await snapshotProfile(profile, stage, store, artifacts);
    const absentStage = await validateBackupStage(fixture(t, 'pi-pa-backup-stage-'));
    unlinkSync(join(profile, artifactBlobPath(hash(binary))));
    await assert.rejects(snapshotProfile(profile, absentStage, store, artifacts), /артефакта недоступен/u);
  } finally { db.close(); store.close(); }

  const parent = fixture(t);
  const orphanPath = artifactBlobPath(hash('orphan'));
  writeFileSync(join(stage, orphanPath), 'orphan');
  await assert.rejects(createProfileBackup(stage, join(parent, 'unregistered'), { validateSnapshot }), invalidBundle);
  unlinkSync(join(stage, orphanPath));
  const stagedDb = new DatabaseSync(join(stage, 'state.sqlite'));
  try { stagedDb.prepare("UPDATE artifact_blobs SET mime = 'text/plain' WHERE sha256 = ?").run(hash(binary)); }
  finally { stagedDb.close(); }
  await assert.rejects(createProfileBackup(stage, join(parent, 'wrong-mime'), { validateSnapshot }), invalidBundle);
  assert.deepEqual(readdirSync(parent), []);
});

test('v17 and v18 bundles restore with the artifact-aware worker when they contain no artifact payload', async t => {
  for (const version of [17, 18]) {
    const parent = fixture(t);
    const source = join(parent, 'source');
    mkdirSync(source);
    const db = new DatabaseSync(join(source, 'state.sqlite'));
    try {
      db.exec(`PRAGMA user_version = ${version};
        CREATE TABLE projects (id TEXT PRIMARY KEY NOT NULL);
        CREATE TABLE conversations (id TEXT PRIMARY KEY NOT NULL);
        CREATE TABLE turns (id TEXT PRIMARY KEY NOT NULL);
        CREATE TABLE commands (id TEXT PRIMARY KEY NOT NULL);
        CREATE TABLE events (id TEXT PRIMARY KEY NOT NULL);`);
    } finally { db.close(); }
    const backup = join(parent, 'backup');
    await createProfileBackup(source, backup, { validateSnapshot });
    await restoreProfileBackup(backup, join(parent, 'restored'), { validateSnapshot });
    mkdirSync(join(source, 'artifacts'));
    writeFileSync(join(source, artifactBlobPath(hash('orphan'))), 'orphan');
    await assert.rejects(createProfileBackup(source, join(parent, 'invalid'), { validateSnapshot }), invalidBundle);
    unlinkSync(join(source, artifactBlobPath(hash('orphan'))));
    rmdirSync(join(source, 'artifacts'));
  }
});
