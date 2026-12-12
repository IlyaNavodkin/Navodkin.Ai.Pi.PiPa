import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { isCoreRequest, isDesktopRequest } from '../../packages/contracts';
import type { WorkflowGraph } from '../../packages/contracts/workflow';
import { Core } from '../../packages/core/core';

const graph: WorkflowGraph = {
  name: 'Artifact evidence',
  nodes: [
    { id: 'start', kind: 'start', label: 'Начало', position: { x: 0, y: 0 }, detail: '' },
    { id: 'end', kind: 'end', label: 'Финиш', position: { x: 300, y: 0 }, detail: '' },
  ],
  edges: [{ id: 'next', source: 'start', target: 'end', branch: 'next' }],
};

test('Core scopes artifact capture, exports exact bytes after restart and includes them in backup', async () => {
  const base = tmpdir();
  const root = await mkdtemp(join(base, 'pipa-artifact-core-'));
  const stage = await mkdtemp(join(base, 'pi-pa-backup-stage-'));
  const profile = join(root, 'profile');
  const one = join(root, 'one');
  const two = join(root, 'two');
  const segments = ['result.dat'];
  const bytes = Buffer.from([255, 0, 0, 13, 10, 4]);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const neverOpenPi = async () => { throw new Error('Artifact capture started Pi'); };
  let core = new Core(profile, neverOpenPi, () => undefined);
  try {
    await Promise.all([mkdir(one), mkdir(two)]);
    await writeFile(join(one, segments[0]), bytes);
    const project = await core.handle({ type: 'project.create', root: one });
    const other = await core.handle({ type: 'project.create', root: two });
    assert.ok('root' in project && 'root' in other);
    const id = randomUUID();
    await core.handle({ type: 'workflow.save', id, expectedVersion: 0, graph });
    const definition = await core.handle({ type: 'workflow.publish', id, expectedVersion: 1 });
    assert.ok('draft' in definition && 'revisions' in definition);
    const run = await core.handle({ type: 'workflow.run.start', projectId: project.id, revisionId: definition.revisions[0].id,
      requestId: randomUUID(), input: 'offline' });
    assert.ok('activations' in run);
    const scope = { runId: run.id, activationId: run.activations[0].id };
    const input = { projectId: project.id, segments, scope };
    await assert.rejects(() => core.handle({ type: 'artifact.capture.preview', ...input, projectId: other.id }), /Шаг артефакта/);
    await assert.rejects(() => core.handle({ type: 'artifact.capture.preview', ...input, scope: { ...scope, turnId: randomUUID() } }), /Шаг артефакта/);
    const preview = await core.handle({ type: 'artifact.capture.preview', ...input });
    assert.ok('kind' in preview && preview.kind === 'artifact_preview' && preview.status === 'ready');
    assert.deepEqual(preview.file, { sha256, sizeBytes: bytes.length, mime: 'application/octet-stream' });
    const command = { type: 'artifact.capture' as const, ...input, expectedSha256: sha256, requestId: randomUUID() };
    const result = await core.handle(command);
    assert.ok('kind' in result && result.kind === 'artifact_capture' && result.status === 'stored');
    await writeFile(join(one, segments[0]), 'different bytes');
    assert.deepEqual(await core.handle(command), result);

    const exported = { type: 'artifact.export.bytes', projectId: project.id, artifactId: result.artifact.id } as const;
    assert.ok(isCoreRequest(exported));
    assert.equal(isDesktopRequest(exported), false);
    await core.close();
    core = new Core(profile, neverOpenPi, () => undefined);
    const content = await core.handle(exported);
    assert.ok(content.status === 'ok');
    assert.deepEqual(Buffer.from(content.base64, 'base64'), bytes);
    assert.deepEqual(await core.handle({ ...exported, projectId: other.id }), { kind: 'artifact_export_content', status: 'unavailable' });
    assert.deepEqual(await core.handle({ type: 'artifact.list', projectId: project.id, runId: run.id }),
      { kind: 'artifact_page', artifacts: [result.artifact] });
    await core.handle({ type: 'profile.backup.snapshot', directory: stage });
    assert.deepEqual(await readFile(join(stage, 'artifacts', `${sha256}.blob`)), bytes);
  } finally {
    await core.close();
    for (const owned of [root, stage]) {
      if (relative(base, dirname(owned)) === '' && /^(pipa-artifact-core|pi-pa-backup-stage)-/.test(basename(owned))) {
        await rm(owned, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  }
});
