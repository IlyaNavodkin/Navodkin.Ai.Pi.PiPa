import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, realpath, rename, rm, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { MAX_PROJECT_DIRECTORY_ENTRIES, MAX_PROJECT_PREVIEW_BYTES } from '../../packages/contracts/files';
import { captureWorkflowFiles, compareWorkflowFiles } from '../../packages/core/workflow-file-review';

async function fixture(t: TestContext) {
  const temp = await realpath(tmpdir());
  const base = await mkdtemp(join(temp, 'pi-pa-review-'));
  t.after(async () => {
    assert.equal(dirname(await realpath(base)), temp);
    await rm(base, { recursive: true, force: true, maxRetries: 3 });
  });
  const root = join(base, 'project');
  await mkdir(root);
  return { root, base };
}

test('compares a persisted non-Git snapshot without storing file contents or absolute paths', async t => {
  const { root } = await fixture(t);
  await mkdir(join(root, 'текст'));
  const document = join(root, 'текст', 'заметка.md');
  const fixedTime = new Date('2025-01-01T10:00:00Z');
  await writeFile(document, 'private A');
  await utimes(document, fixedTime, fixedTime);
  await writeFile(join(root, 'before.txt'), 'private B');
  await writeFile(join(root, '__proto__'), 'private C');
  const saved = JSON.stringify(await captureWorkflowFiles(root));
  assert.ok(!saved.includes('private') && !saved.includes('pi-pa-review-'));
  const baseline = JSON.parse(saved);
  assert.equal(baseline.partial, false);
  assert.equal(baseline.files.length, 3);
  assert.deepEqual((await compareWorkflowFiles(root, baseline)).changes, []);
  await writeFile(document, 'private D');
  await utimes(document, fixedTime, fixedTime);
  await unlink(join(root, 'before.txt'));
  await writeFile(join(root, 'added.bin'), Buffer.from([255, 0, 5]));
  const result = await compareWorkflowFiles(root, baseline);
  assert.equal(result.kind, 'workflow_file_comparison');
  assert.equal(result.capturedAt, baseline.capturedAt);
  assert.ok(Date.parse(result.checkedAt) >= Date.parse(result.capturedAt));
  assert.equal(result.partial, false);
  assert.deepEqual(Object.fromEntries(result.changes.map(item => [item.path, item.status])), {
    'added.bin': 'added', 'before.txt': 'deleted', 'текст/заметка.md': 'modified',
  });
  assert.equal(JSON.stringify(baseline), saved);
  assert.ok(!JSON.stringify(result).includes('sha256'));
});

test('skips repository metadata, dependencies, junctions and hard links without falsely reporting deletion', async t => {
  const { root, base } = await fixture(t);
  for (const name of ['.git', 'NODE_MODULES', 'src']) {
    await mkdir(join(root, name));
    await writeFile(join(root, name, 'test.txt'), name);
  }
  const baseline = await captureWorkflowFiles(root);
  assert.equal(baseline.partial, true);
  assert.deepEqual(baseline.files.map(file => file.path), ['src/test.txt']);
  const outside = join(base, 'outside');
  await rename(join(root, 'src'), outside);
  await writeFile(join(outside, 'hidden.txt'), 'private');
  await symlink(outside, join(root, 'src'), process.platform === 'win32' ? 'junction' : 'dir');
  await link(join(outside, 'hidden.txt'), join(root, 'hardlink'));
  const result = await compareWorkflowFiles(root, baseline);
  assert.equal(result.partial, true);
  assert.deepEqual(result.changes, [{ path: 'src/test.txt', status: 'uncertain' }]);
  const skipped = await captureWorkflowFiles(root);
  assert.deepEqual(skipped.files, []);
  assert.ok(!JSON.stringify(skipped).includes('hidden.txt'));
});

test('missing roots cannot prove removals or additions', async t => {
  const { root, base } = await fixture(t);
  const missing = await captureWorkflowFiles(join(base, 'missing'));
  await writeFile(join(root, 'a'), 'content');
  const available = await captureWorkflowFiles(root);
  const uncertain = [{ path: 'a', status: 'uncertain' }];
  assert.deepEqual((await compareWorkflowFiles(root, missing)).changes, uncertain);
  const result = await compareWorkflowFiles(join(base, 'missing'), available);
  assert.equal(result.partial, true);
  assert.deepEqual(result.changes, uncertain);
});

test('large files use metadata with partial coverage and mark same-size timestamp changes as uncertain', async t => {
  const { root } = await fixture(t);
  const file = join(root, 'large');
  await writeFile(file, Buffer.alloc(MAX_PROJECT_PREVIEW_BYTES + 1));
  const baseline = await captureWorkflowFiles(root);
  assert.equal(baseline.partial, true);
  assert.equal(baseline.files[0].sha256, undefined);
  await utimes(file, 1000000000, 1000000000);
  assert.deepEqual((await compareWorkflowFiles(root, baseline)).changes, [{ path: 'large', status: 'uncertain' }]);
  await writeFile(file, 'smaller');
  assert.deepEqual((await compareWorkflowFiles(root, baseline)).changes, [{ path: 'large', status: 'modified' }]);
});

test('a truncated directory cannot establish absence', async t => {
  const { root } = await fixture(t);
  await writeFile(join(root, 'old'), 'old');
  const baseline = await captureWorkflowFiles(root);
  await unlink(join(root, 'old'));
  await Promise.all(Array.from({ length: MAX_PROJECT_DIRECTORY_ENTRIES + 1 }, (_, i) => writeFile(join(root, String(i)), '')));
  const result = await compareWorkflowFiles(root, baseline);
  assert.equal(result.partial, true);
  assert.ok(result.changes.length <= MAX_PROJECT_DIRECTORY_ENTRIES + 1);
  // Under concurrent test load the time budget may also elapse before the directory is finished.
  const old = result.changes.find(change => change.path === 'old');
  assert.ok(!old || old.status === 'uncertain');
});

test('different scan budgets do not report changes outside the overlapping sample', async t => {
  const { root } = await fixture(t);
  await mkdir(join(root, 'later'));
  await writeFile(join(root, 'later', 'unobserved'), 'content');
  await writeFile(join(root, 'first'), 'unchanged');
  const original = await captureWorkflowFiles(root);
  const first = original.files.find(file => file.path === 'first')!;
  const limited = { ...original, partial: true, files: [{ ...first, sha256: undefined }], limited: ['later'] };
  await writeFile(join(root, 'new'), 'real change');
  const result = await compareWorkflowFiles(root, limited);
  assert.equal(result.partial, true);
  assert.deepEqual(result.changes, [{ path: 'new', status: 'added' }]);
});
