import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { test, type TestContext } from 'node:test';
import { isDesktopRequest, type Project } from '../../packages/contracts';
import { MAX_PROJECT_DIRECTORY_ENTRIES, MAX_PROJECT_PREVIEW_BYTES } from '../../packages/contracts/files';
import { Core } from '../../packages/core/core';
import { listProjectFiles, readProjectFile } from '../../packages/core/project-files';

async function fixture(t: TestContext) {
  const temporary = await fs.realpath(tmpdir());
  const base = await fs.mkdtemp(join(temporary, 'pi-pa-files-'));
  const root = join(base, 'project');
  await fs.mkdir(root);
  t.after(async () => {
    const target = await fs.realpath(base);
    assert.equal(dirname(target), temporary);
    await fs.rm(target, { recursive: true, force: true });
  });
  return { base, root };
}

test('validates portable segments and resolves the root exclusively from the stored project', async t => {
  const { base, root } = await fixture(t);
  const directory = join(root, 'Документация');
  await fs.mkdir(directory);
  await fs.writeFile(join(directory, 'руководство.md'), 'Привет, мир\n');
  const core = new Core(join(base, 'profile'), async () => { throw new Error('Pi is not used for file browsing'); }, () => {});
  try {
    const project = await core.handle({ type: 'project.create', root }) as Project;
    const request = { type: 'project.files.list', projectId: project.id, segments: [] } as const;
    const rootListing = await core.handle({ ...request, segments: [] });
    assert.deepEqual(rootListing, { kind: 'directory', status: 'ok', entries: [{ name: 'Документация', type: 'directory' }], truncated: false });
    const suggest = {type:'project.files.suggest', projectId:project.id, query:'РУКОВ'} as const;
    assert.ok(isDesktopRequest(suggest));
    assert.equal(isDesktopRequest({...suggest,query:'a\nb'}),false);
    const matches = {kind:'file_suggestions',matches:[{directory:false,segments:['Документация','руководство.md']}],truncated:false};
    assert.deepEqual(await core.handle(suggest),matches);
    assert.deepEqual(await core.handle({...suggest,query:'Документация\\рук'}),matches);
    assert.deepEqual(await core.handle({...suggest,query:'../'}),{kind:'file_suggestions',matches:[],truncated:false,issue:'invalid_path'});
    assert.deepEqual(
      await core.handle({ type: 'project.files.read', projectId: project.id, segments: ['Документация', 'руководство.md'] }),
      { kind: 'file', status: 'ok', text: 'Привет, мир\n', sizeBytes: Buffer.byteLength('Привет, мир\n') },
    );
    for (const segment of ['..', '.', 'a/b', 'a\\b', 'C:\\Windows', 'file:stream', 'NUL.txt', 'COM¹.log', 'dir. ', '\\server\\share']) {
      assert.deepEqual(await core.handle({ ...request, segments: [segment] }), { kind: 'directory', status: 'invalid_path' }, segment);
    }
    assert.equal(isDesktopRequest({ ...request, segments: 'not-an-array' }), false);
    assert.equal(isDesktopRequest({ ...request, segments: Array.from({ length: 33 }, () => 'folder') }), false);
    await assert.rejects(core.handle({ ...request, projectId: randomUUID(), segments: [] }), /проект не найден/i);
  } finally { await core.close(); }
});

test('never follows junction or symlink paths, including a replaced project root', async t => {
  const { base, root } = await fixture(t);
  const other = join(base, 'other');
  await fs.mkdir(other);
  await fs.writeFile(join(other, 'marker.txt'), 'Outside the selected root');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  await fs.symlink(other, join(root, 'linked'), linkType);
  const listing = await listProjectFiles(root, []);
  assert.deepEqual(listing, { kind: 'directory', status: 'ok', entries: [{ name: 'linked', type: 'blocked' }], truncated: false });
  assert.deepEqual(await listProjectFiles(root, ['linked']), { kind: 'directory', status: 'blocked' });
  assert.deepEqual(await readProjectFile(root, ['linked', 'marker.txt']), { kind: 'file', status: 'blocked' });
  await fs.rename(root, join(base, 'project-original'));
  await fs.symlink(other, root, linkType);
  assert.deepEqual(await listProjectFiles(root, []), { kind: 'directory', status: 'blocked' });
});

test('blocks a hard-linked file that can also be named outside the project', async t => {
  const { base, root } = await fixture(t);
  const outside = join(base, 'outside.txt');
  await fs.writeFile(outside, 'Outside the selected root');
  await fs.link(outside, join(root, 'hard-link.txt'));
  assert.deepEqual(await listProjectFiles(root, []), {
    kind: 'directory', status: 'ok', entries: [{ name: 'hard-link.txt', type: 'blocked' }], truncated: false,
  });
  assert.deepEqual(await readProjectFile(root, ['hard-link.txt']), { kind: 'file', status: 'blocked' });
});

test('returns distinct preview issues, caps directory output and leaves files untouched', async t => {
  const { root } = await fixture(t);
  await Promise.all([
    fs.writeFile(join(root, 'binary.txt'), Uint8Array.from([0x41, 0x00, 0x42])),
    fs.writeFile(join(root, 'invalid.txt'), Uint8Array.from([0x41, 0xc3, 0x28])),
    fs.writeFile(join(root, 'large.txt'), new Uint8Array(MAX_PROJECT_PREVIEW_BYTES + 1).fill(0x61)),
    fs.mkdir(join(root, 'directory')),
  ]);
  const previews = await Promise.all([
    readProjectFile(root, ['missing.txt']),
    readProjectFile(root, ['binary.txt']),
    readProjectFile(root, ['invalid.txt']),
    readProjectFile(root, ['large.txt']),
    readProjectFile(root, ['directory']),
    listProjectFiles(root, ['binary.txt']),
  ]);
  assert.deepEqual(previews.map(result => result.status), ['not_found', 'binary', 'invalid_utf8', 'too_large', 'not_file', 'not_directory']);
  assert.deepEqual(await fs.readFile(join(root, 'binary.txt')), Buffer.from([0x41, 0x00, 0x42]));
  for (let index = 0; index < MAX_PROJECT_DIRECTORY_ENTRIES; index++) {
    await fs.writeFile(join(root, `file-${index}.txt`), '');
  }
  const listing = await listProjectFiles(root, []);
  assert.equal(listing.status, 'ok');
  if (listing.status === 'ok') {
    assert.equal(listing.entries.length, MAX_PROJECT_DIRECTORY_ENTRIES);
    assert.equal(listing.truncated, true);
  }
});

test('does not publish preview bytes if the selected file is replaced concurrently', async t => {
  const { root } = await fixture(t);
  const file = join(root, 'current.txt');
  await fs.writeFile(file, 'original content');
  const originalOpen = fs.open;
  const interceptor = t.mock.method(fs, 'open', async (...args: Parameters<typeof originalOpen>) => {
    if (typeof args[0] === 'string' && relative(file, args[0]) === '') {
      await fs.rename(file, join(root, 'previous.txt'));
      await fs.writeFile(file, 'replacement content');
    }
    return originalOpen(...args);
  });
  assert.deepEqual(await readProjectFile(root, ['current.txt']), { kind: 'file', status: 'changed' });
  assert.equal(interceptor.mock.callCount(), 1);
});
