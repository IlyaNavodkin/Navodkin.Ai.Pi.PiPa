import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { BrowserWindow } from 'electron';
import { exportArtifact } from '../../apps/desktop/main/artifact-export';
import { publishExclusiveExport } from '../../apps/desktop/main/file-export';
import { isArtifactExportBytesRequest, isArtifactExportRequest, type ArtifactExportContent } from '../../packages/contracts/artifacts';

function fixture(t: TestContext): string {
  const tmp = realpathSync(tmpdir());
  const root = mkdtempSync(join(tmp, 'pi-pa-artifact-export-'));
  t.after(() => {
    const resolved = realpathSync(root);
    assert.equal(dirname(resolved), tmp);
    assert.ok(basename(resolved).startsWith('pi-pa-artifact-export-'));
    rmSync(resolved, { recursive: true, force: true, maxRetries: 3 });
  });
  return root;
}

const window = {} as BrowserWindow;

function selection(bytes: Buffer) {
  const artifactId = randomUUID();
  const projectId = randomUUID();
  const content: Extract<ArtifactExportContent, { status: 'ok' }> = {
    kind: 'artifact_export_content',
    status: 'ok',
    artifact: {
      id: artifactId, projectId, segments: ['reports', 'результат.bin'], sizeBytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      mime: 'application/octet-stream', createdAt: new Date().toISOString(),
    },
    base64: bytes.toString('base64'),
  };
  return { request: { projectId, artifactId }, content, read: async () => content };
}

test('native artifact export keeps exact bytes and displays the safe filename in a localized Save As', async t => {
  const root = fixture(t);
  const bytes = Buffer.from([0x00, 0xff, 0x7f, 0x0d, 0x0a]);
  const { request, read } = selection(bytes);
  const destination = join(root, 'saved.raw');
  const result = await exportArtifact(window, { ...request, locale: 'en' }, read, () => true, async (owner, options) => {
    assert.equal(owner, window);
    assert.equal(options.title, 'Export artifact');
    assert.equal(options.defaultPath, 'результат.bin');
    assert.equal(options.buttonLabel, 'Save');
    assert.deepEqual(options.properties, ['dontAddToRecent']);
    return { canceled: false, filePath: destination };
  });
  assert.deepEqual(result, { status: 'exported', name: 'saved.raw', sizeBytes: bytes.length });
  assert.deepEqual(readFileSync(destination), bytes);
  assert.deepEqual(readdirSync(root), ['saved.raw']);
});

test('native export cancels cleanly and never overwrites an existing or concurrently created destination', async t => {
  const root = fixture(t);
  const { request, read } = selection(Buffer.alloc(0));
  assert.deepEqual(await exportArtifact(window, request, read, () => true, async () => ({ canceled: true, filePath: '' })),
    { status: 'cancelled' });
  assert.deepEqual(readdirSync(root), []);
  const existing = join(root, 'existing.txt');
  writeFileSync(existing, 'original');
  assert.deepEqual(await exportArtifact(window, request, read, () => true,
    async () => ({ canceled: false, filePath: existing })), { status: 'error', reason: 'exists' });
  assert.equal(readFileSync(existing, 'utf8'), 'original');
  const racing = join(root, 'late.txt');
  let canWriteChecks = 0;
  assert.deepEqual(await exportArtifact(window, request, read, () => {
    if (++canWriteChecks === 5) writeFileSync(racing, 'late writer');
    return true;
  }, async () => ({ canceled: false, filePath: racing })), { status: 'error', reason: 'exists' });
  assert.equal(readFileSync(racing, 'utf8'), 'late writer');
  assert.deepEqual(readdirSync(root).sort(), ['existing.txt', 'late.txt']);
});

test('raw export rejects cross-project data, modified bytes and renderer-supplied paths before any dialog', async () => {
  const { request, content } = selection(Buffer.from('original'));
  assert.ok(isArtifactExportRequest({ ...request, locale: 'ru' }));
  assert.equal(isArtifactExportRequest({ ...request, filePath: 'selected-by-renderer.bin' }), false);
  assert.ok(isArtifactExportBytesRequest({ type: 'artifact.export.bytes', ...request }));
  assert.equal(isArtifactExportBytesRequest({ type: 'artifact.export.bytes', ...request, filePath: 'payload' }), false);
  const dialog = async () => assert.fail('Invalid content must not open a dialog');
  const other: ArtifactExportContent = { ...content, artifact: { ...content.artifact, projectId: randomUUID() } };
  assert.deepEqual(await exportArtifact(window, request, async () => other, () => true, dialog), { status: 'error', reason: 'invalid_snapshot' });
  assert.deepEqual(await exportArtifact(window, request, async () => ({ ...content, base64: Buffer.from('tampered').toString('base64') }),
    () => true, dialog), { status: 'error', reason: 'invalid_snapshot' });
});

test('native export propagates a busy read without opening Save As', async () => {
  const { request } = selection(Buffer.from('fixture'));
  const result = await exportArtifact(window, request, async () => ({ kind: 'artifact_export_content', status: 'busy' }),
    () => true, async () => assert.fail('A busy read must not open a dialog'));
  assert.deepEqual(result, { status: 'error', reason: 'busy' });
});

test('shared publisher retains JSON filename policy separately from byte-exact publication', async t => {
  const root = fixture(t);
  const allowsJson = (name: string) => name.toLowerCase().endsWith('.json');
  const encoded = Buffer.from('{"значение": 1}\n');
  assert.deepEqual(await publishExclusiveExport(join(root, 'wrong.md'), encoded, () => true, allowsJson),
    { status: 'error', reason: 'invalid_destination' });
  const correct = join(root, 'right.JSON');
  assert.deepEqual(await publishExclusiveExport(correct, encoded, () => true, allowsJson),
    { status: 'exported', name: 'right.JSON', sizeBytes: encoded.length });
  assert.deepEqual(readFileSync(correct), encoded);
});
