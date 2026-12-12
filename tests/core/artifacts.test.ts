import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import {
  ARTIFACT_PAGE_SIZE, isArtifactRequest, MAX_ARTIFACT_BYTES, MAX_ARTIFACTS_PER_PROFILE,
  type ArtifactCaptureRequest, type ArtifactMetadata, type ArtifactScope,
} from '../../packages/contracts/artifacts';
import { Artifacts, ARTIFACT_BLOB_DIRECTORY, migrateArtifacts, type ArtifactHost } from '../../packages/core/artifacts';
import { RequestError } from '../../packages/core/request-error';

function fixture(t: TestContext) {
  const tmp = realpathSync(tmpdir());
  const base = mkdtempSync(join(tmp, 'pi-pa-artifact-test-'));
  const profile = join(base, 'profile');
  const root = join(base, 'project');
  const otherRoot = join(base, 'other');
  for (const directory of [profile, root, otherRoot]) mkdirSync(directory);
  const projectId = randomUUID();
  const otherId = randomUUID();
  const scope = { runId: randomUUID(), activationId: randomUUID(), turnId: randomUUID() };
  const db = new DatabaseSync(join(profile, 'state.sqlite'));
  db.exec(`PRAGMA foreign_keys = ON;
    CREATE TABLE projects (id TEXT PRIMARY KEY NOT NULL);
    CREATE TABLE workflow_runs (id TEXT PRIMARY KEY NOT NULL);
    CREATE TABLE workflow_activations (id TEXT PRIMARY KEY NOT NULL);
    CREATE TABLE turns (id TEXT PRIMARY KEY NOT NULL);`);
  db.prepare('INSERT INTO projects VALUES (?), (?)').run(projectId, otherId);
  db.prepare('INSERT INTO workflow_runs VALUES (?)').run(scope.runId);
  db.prepare('INSERT INTO workflow_activations VALUES (?)').run(scope.activationId);
  db.prepare('INSERT INTO turns VALUES (?)').run(scope.turnId);
  migrateArtifacts(db);
  let allowed = true;
  let checks = 0;
  const host: ArtifactHost = {
    projectRoot(id) {
      if (id === projectId) return root;
      if (id === otherId) return otherRoot;
      throw new RequestError('Проект не найден.');
    },
    validateScope(id, supplied: ArtifactScope) {
      checks++;
      if (id !== projectId || supplied.runId !== scope.runId || supplied.activationId !== scope.activationId ||
          supplied.turnId !== scope.turnId || !allowed) throw new RequestError('Активация больше недоступна.');
    },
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
  };
  t.after(() => {
    db.close();
    const resolved = realpathSync(base);
    assert.equal(dirname(resolved), tmp);
    assert.ok(basename(resolved).startsWith('pi-pa-artifact-test-'));
    rmSync(resolved, { recursive: true, force: true, maxRetries: 3 });
  });
  return {
    artifacts: new Artifacts(db, profile, host), db, profile, root, otherRoot, projectId, otherId, scope, host,
    revokeScope: () => { allowed = false; }, checks: () => checks,
  };
}

function hash(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function capture(projectId: string, segments: string[], expectedSha256: string): ArtifactCaptureRequest {
  return { type: 'artifact.capture', projectId, segments, expectedSha256, requestId: randomUUID() };
}

test('capture stores immutable exact file bytes, deduplicates content and replays its scoped receipt after source edits', async t => {
  const { artifacts, db, profile, root, projectId, otherId, host } = fixture(t);
  const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('Привет\r\n')]);
  writeFileSync(join(root, 'report.txt'), bytes);
  writeFileSync(join(root, 'copy.txt'), bytes);
  const request = capture(projectId, ['report.txt'], hash(bytes));
  assert.ok(isArtifactRequest(request));
  const preview = await artifacts.preview({ type: 'artifact.capture.preview', projectId, segments: request.segments });
  assert.deepEqual(preview, { kind: 'artifact_preview', status: 'ready', text: 'Привет\r\n', file: {
    sha256: hash(bytes), sizeBytes: bytes.length, mime: 'text/plain',
  } });
  const first = artifacts.capture(request);
  const replay = artifacts.capture({ ...request });
  assert.equal(first, replay);
  assert.throws(() => artifacts.capture({ ...request, segments: ['copy.txt'] }), /Конфликт requestId/u);
  const recorded = await first;
  assert.equal(recorded.status, 'stored');
  if (recorded.status !== 'stored') return;
  const second = await artifacts.capture(capture(projectId, ['copy.txt'], hash(bytes)));
  assert.equal(second.status, 'stored');
  if (second.status !== 'stored') return;
  assert.notEqual(recorded.artifact.id, second.artifact.id);
  assert.deepEqual(readdirSync(join(profile, ARTIFACT_BLOB_DIRECTORY)), [hash(bytes) + '.blob']);
  const native = await artifacts.readExport(projectId, recorded.artifact.id);
  assert.equal(native.status, 'ok');
  if (native.status === 'ok') assert.deepEqual(Buffer.from(native.bytes), bytes);
  const exportList = artifacts.backupEntries();
  assert.deepEqual(exportList, [{ path: 'artifacts/' + hash(bytes) + '.blob', sha256: hash(bytes), sizeBytes: bytes.length }]);
  const archived = await artifacts.readBackupBlob(exportList[0]);
  assert.equal(archived.status, 'ok');
  if (archived.status === 'ok') assert.deepEqual(Buffer.from(archived.bytes), bytes);
  assert.equal((await artifacts.readBackupBlob({ ...exportList[0], path: 'state.sqlite' })).status, 'unavailable');
  writeFileSync(join(root, 'report.txt'), Buffer.alloc(bytes.length, 0x61));
  const reopened = new Artifacts(db, profile, host);
  assert.deepEqual(await reopened.capture(request), recorded);
  assert.equal((await reopened.capture({ ...request, requestId: randomUUID() })).status, 'changed');
  assert.deepEqual(await reopened.read({ type: 'artifact.read', projectId, artifactId: recorded.artifact.id }), {
    kind: 'artifact_read', status: 'text', artifact: recorded.artifact, text: 'Привет\r\n',
  });
  await assert.rejects(reopened.readExport(otherId, recorded.artifact.id), /не найден/u);
  assert.throws(() => reopened.list({ type: 'artifact.list', projectId: otherId, before: recorded.artifact.id }), /недоступна/u);
});

test('capture refuses outside paths, junctions, hard links and oversized data, while exporting bounded binary bytes', async t => {
  const { artifacts, root, otherRoot, projectId } = fixture(t);
  const binary = Buffer.from([0, 0xff, 1, 0x70]);
  writeFileSync(join(root, 'binary.bin'), binary);
  writeFileSync(join(otherRoot, 'outside.txt'), 'outside');
  linkSync(join(otherRoot, 'outside.txt'), join(root, 'external-link.txt'));
  symlinkSync(otherRoot, join(root, 'junction'), 'junction');
  writeFileSync(join(root, 'oversize.bin'), '');
  truncateSync(join(root, 'oversize.bin'), MAX_ARTIFACT_BYTES + 1);
  const malformed = capture(projectId, ['..', 'outside.txt'], hash('outside'));
  assert.equal(isArtifactRequest(malformed), false);
  assert.equal((await artifacts.capture(malformed)).status, 'invalid_path');
  assert.equal((await artifacts.capture(capture(projectId, ['junction', 'outside.txt'], hash('outside')))).status, 'blocked');
  assert.equal((await artifacts.capture(capture(projectId, ['external-link.txt'], hash('outside')))).status, 'blocked');
  assert.equal((await artifacts.preview({ type: 'artifact.capture.preview', projectId, segments: ['oversize.bin'] })).status, 'too_large');
  const recorded = await artifacts.capture(capture(projectId, ['binary.bin'], hash(binary)));
  assert.equal(recorded.status, 'stored');
  if (recorded.status !== 'stored') return;
  const result = await artifacts.read({ type: 'artifact.read', projectId, artifactId: recorded.artifact.id });
  assert.equal(result.status, 'binary');
  assert.equal(result.artifact.mime, 'application/octet-stream');
  const exported = await artifacts.readExport(projectId, recorded.artifact.id);
  assert.equal(exported.status, 'ok');
  if (exported.status === 'ok') assert.deepEqual(Buffer.from(exported.bytes), binary);
});

test('publication precedes scoped metadata validation, and bounded reconciliation keeps live and unrelated files', async t => {
  const { artifacts, profile, root, projectId, otherId, scope, checks, revokeScope } = fixture(t);
  const preserved = 'оставить';
  writeFileSync(join(root, 'live.txt'), preserved);
  const known = await artifacts.capture({ ...capture(projectId, ['live.txt'], hash(preserved)), scope });
  assert.equal(known.status, 'stored');
  assert.equal(checks(), 2);
  assert.throws(() => artifacts.capture({ ...capture(otherId, ['live.txt'], hash(preserved)), scope }), /недоступна/u);
  const abandoned = 'orphan';
  writeFileSync(join(root, 'abandoned.txt'), abandoned);
  const saving = artifacts.capture({ ...capture(projectId, ['abandoned.txt'], hash(abandoned)), scope });
  revokeScope();
  await assert.rejects(saving, /недоступна/u);
  const blobRoot = join(profile, ARTIFACT_BLOB_DIRECTORY);
  assert.ok(readdirSync(blobRoot).includes(hash(abandoned) + '.blob'));
  const temp = '.artifact-stage-' + randomUUID();
  writeFileSync(join(blobRoot, temp), 'pending stage');
  writeFileSync(join(blobRoot, 'unrelated.txt'), 'unrelated');
  const firstSweep = artifacts.reconcileOrphans();
  assert.equal(artifacts.reconcileOrphans(), firstSweep);
  assert.deepEqual(await firstSweep, { removed: 2, truncated: false });
  assert.deepEqual(readdirSync(blobRoot).sort(), [hash(preserved) + '.blob', 'unrelated.txt'].sort());
  const listing = artifacts.list({ type: 'artifact.list', projectId, runId: scope.runId });
  assert.equal(listing.artifacts.length, 1);
  assert.deepEqual(listing.artifacts[0].scope, scope);
  assert.equal(artifacts.list({ type: 'artifact.list', projectId: otherId, runId: scope.runId }).artifacts.length, 0);
});

test('capture limits concurrent reads, retains valid receipts at quota and pages the immutable project history', async t => {
  const { artifacts, db, root, projectId, host } = fixture(t);
  writeFileSync(join(root, 'report.txt'), 'one');
  const requests = Array.from({ length: 5 }, () => capture(projectId, ['report.txt'], hash('one')));
  const receipts = await Promise.all(requests.map(request => artifacts.capture(request)));
  assert.deepEqual(receipts.map(item => item.status), ['stored', 'stored', 'stored', 'stored', 'busy']);
  assert.equal(artifacts.backupEntries().length, 1);
  const insert = db.prepare(`INSERT INTO artifacts (id, project_id, segments, sha256, request_id, fingerprint, created_at)
    VALUES (?, ?, '["report.txt"]', ?, ?, ?, '2026-01-01T00:00:00.000Z')`);
  host.transaction(() => {
    for (let count = 4; count < MAX_ARTIFACTS_PER_PROFILE; count++) {
      insert.run(randomUUID(), projectId, hash('one'), randomUUID(), hash('fixture'));
    }
  });
  assert.equal((await artifacts.capture(requests[4])).status, 'limit');
  assert.deepEqual(await artifacts.capture(requests[0]), receipts[0]);
  const page = artifacts.list({ type: 'artifact.list', projectId });
  assert.equal(page.artifacts.length, ARTIFACT_PAGE_SIZE);
  assert.ok(page.nextBefore);
  const next = artifacts.list({ type: 'artifact.list', projectId, before: page.nextBefore });
  assert.equal(next.artifacts.length, ARTIFACT_PAGE_SIZE);
  assert.equal(new Set([...page.artifacts, ...next.artifacts].map(item => item.id)).size, ARTIFACT_PAGE_SIZE * 2);
});

test('a same-size change in stored bytes is detected and cannot overwrite the existing artifact blob', async t => {
  const { artifacts, profile, root, projectId } = fixture(t);
  writeFileSync(join(root, 'report.txt'), 'abc');
  const request = capture(projectId, ['report.txt'], hash('abc'));
  const stored = await artifacts.capture(request);
  assert.equal(stored.status, 'stored');
  if (stored.status !== 'stored') return;
  writeFileSync(join(profile, ARTIFACT_BLOB_DIRECTORY, hash('abc') + '.blob'), 'xyz');
  assert.equal((await artifacts.readExport(projectId, stored.artifact.id)).status, 'corrupt');
  assert.equal((await artifacts.readBackupBlob(artifacts.backupEntries()[0])).status, 'corrupt');
  assert.equal((await artifacts.capture({ ...request, requestId: randomUUID() })).status, 'storage_failed');
  assert.deepEqual(await artifacts.capture(request), stored);
  assert.equal(artifacts.list({ type: 'artifact.list', projectId }).artifacts.length, 1);
});

test('scoped previews and exports share four live reads, while backup can read independently and shutdown drains them', async t => {
  const { artifacts, root, otherRoot, projectId, otherId } = fixture(t);
  const entries: ArtifactMetadata[] = [];
  for (let index = 0; index < 5; index++) {
    const name = `report-${index}.txt`;
    const text = `report ${index}`;
    writeFileSync(join(root, name), text);
    const result = await artifacts.capture(capture(projectId, [name], hash(text)));
    assert.ok(result.status === 'stored');
    entries.push(result.artifact);
  }
  writeFileSync(join(otherRoot, 'copy.txt'), 'report 0');
  const duplicate = await artifacts.capture(capture(otherId, ['copy.txt'], entries[0].sha256));
  assert.ok(duplicate.status === 'stored');

  const files = require('../../packages/core/project-files') as typeof import('../../packages/core/project-files');
  const readProjectBytes = files.readProjectBytes;
  const release = Promise.withResolvers<void>();
  const reads: string[] = [];
  t.mock.method(files, 'readProjectBytes', async (folder: string, segments: string[], limit: number) => {
    reads.push(segments.join('/'));
    await release.promise;
    return readProjectBytes(folder, segments, limit);
  });

  const preview = (index: number) => artifacts.read({ type: 'artifact.read', projectId, artifactId: entries[index].id });
  const exporting = (index: number) => artifacts.readExport(projectId, entries[index].id);
  const first = preview(0);
  const second = exporting(1);
  const third = preview(2);
  const fourth = preview(3);
  const shared = artifacts.readExport(otherId, duplicate.artifact.id);
  const pending: Promise<unknown>[] = [first, second, third, fourth, shared];
  try {
    assert.deepEqual(reads, entries.slice(0, 4).map(entry => `artifacts/${entry.sha256}.blob`));
    await assert.rejects(artifacts.readExport(otherId, entries[0].id), /не найден/u);
    assert.equal((await Promise.race([preview(4), setImmediate(null)]))?.status, 'busy');
    assert.equal((await Promise.race([exporting(4), setImmediate(null)]))?.status, 'busy');
    assert.equal(reads.length, 4);

    const backupEntry = artifacts.backupEntries().find(entry => entry.sha256 === entries[4].sha256);
    assert.ok(backupEntry);
    const backup = artifacts.readBackupBlob(backupEntry);
    pending.push(backup);
    assert.equal(reads.length, 5);
    assert.equal(reads.at(-1), backupEntry.path);

    let drained = false;
    const shutdown = artifacts.settle().then(() => { drained = true; });
    await setImmediate();
    assert.equal(drained, false);
    release.resolve();
    assert.equal((await first).status, 'text');
    const reused = await shared;
    assert.equal(reused.status, 'ok');
    if (reused.status === 'ok') assert.equal(Buffer.from(reused.bytes).toString('utf8'), 'report 0');
    assert.deepEqual(reused.artifact, duplicate.artifact);
    assert.equal((await backup).status, 'ok');
    await shutdown;

    assert.equal((await preview(4)).status, 'text');
    assert.equal(reads.length, 6);
  } finally {
    release.resolve();
    await Promise.allSettled(pending);
    await artifacts.settle();
  }
});
