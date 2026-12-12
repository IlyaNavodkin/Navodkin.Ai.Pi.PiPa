import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import {
  createProfileBackup, INCOMPLETE_PROFILE_RESTORE, ProfileBackupError, restoreProfileBackup,
  type ProfileBackupManifest,
} from '../../packages/core/profile-backup';

async function fixture(t: TestContext) {
  const temporary = await fs.realpath(tmpdir());
  const root = await fs.mkdtemp(join(temporary, 'pipa-backup-test-'));
  t.after(async () => {
    const target = await fs.realpath(root);
    assert.equal(dirname(target), temporary);
    await fs.rm(target, { recursive: true, force: true, maxRetries: 2 });
  });
  const source = join(root, 'snapshot');
  const bundle = join(root, 'backup');
  const profile = join(root, 'restored');
  const chatId = randomUUID();
  const transcript = ['sessions', chatId, 'history.jsonl'];
  await fs.mkdir(join(source, ...transcript.slice(0, -1)), { recursive: true });
  const database = new DatabaseSync(join(source, 'state.sqlite'));
  try {
    database.exec('CREATE TABLE history (id TEXT PRIMARY KEY, message TEXT NOT NULL)');
    database.prepare('INSERT INTO history VALUES (?, ?)').run(chatId, 'Диалог сохранён');
  } finally { database.close(); }
  const header = JSON.stringify({ type: 'session', id: randomUUID(), cwd: join(root, 'project') });
  const body = JSON.stringify({ type: 'message', message: { role: 'user', content: 'Привет.\n'.repeat(20_000) } });
  await fs.writeFile(join(source, ...transcript), [header, body, ''].join('\n'));
  return { root, source, bundle, profile, transcript, chatId };
}

function expectIssue(code: ProfileBackupError['code']): (failure: unknown) => boolean {
  return failure => failure instanceof ProfileBackupError && failure.code === code;
}

test('streams a SQLite snapshot and Pi transcript with exact hashes and excludes other profile data', async t => {
  const { source, bundle, profile, transcript, chatId } = await fixture(t);
  await fs.mkdir(join(source, 'Partitions'));
  await fs.writeFile(join(source, 'Partitions', 'Cookies'), 'private browser data');
  await fs.writeFile(join(source, 'auth.json'), 'external model credentials');
  await fs.writeFile(join(source, 'state.sqlite-wal'), 'stale WAL');
  await fs.writeFile(join(source, ...transcript.slice(0, -1), 'agent-config.json'), 'private provider settings');

  const manifest = await createProfileBackup(source, bundle);
  assert.deepEqual(manifest.files.map(item => item.path), [transcript.join('/'), 'state.sqlite']);
  assert.deepEqual(JSON.parse(await fs.readFile(join(bundle, 'manifest.json'), 'utf8')), manifest);
  assert.deepEqual((await fs.readdir(bundle)).sort(), ['manifest.json', 'sessions', 'state.sqlite']);
  for (const entry of manifest.files) {
    const content = await fs.readFile(join(source, ...entry.path.split('/')));
    assert.equal(entry.sizeBytes, content.length);
    assert.equal(entry.sha256, createHash('sha256').update(content).digest('hex'));
  }

  const restored = await restoreProfileBackup(bundle, profile, {
    async validateSnapshot(sqlitePath) {
      assert.equal(sqlitePath, join(profile, 'state.sqlite'));
      assert.equal((await fs.stat(join(profile, INCOMPLETE_PROFILE_RESTORE))).isFile(), true);
      const database = new DatabaseSync(sqlitePath, { readOnly: true });
      try {
        const row = database.prepare('SELECT message FROM history WHERE id = ?').get(chatId);
        assert.equal(row?.message, 'Диалог сохранён');
      } finally { database.close(); }
    },
  });
  assert.deepEqual(restored, manifest);
  assert.deepEqual((await fs.readdir(profile)).sort(), ['sessions', 'state.sqlite']);
  assert.deepEqual(await fs.readFile(join(profile, ...transcript)), await fs.readFile(join(source, ...transcript)));
  assert.deepEqual(await fs.readFile(join(profile, 'state.sqlite')), await fs.readFile(join(source, 'state.sqlite')));
});

test('never overwrites existing paths, including a concurrently allocated target', async t => {
  const { source, bundle, profile, root } = await fixture(t);
  const competing = await Promise.allSettled([createProfileBackup(source, bundle), createProfileBackup(source, bundle)]);
  assert.equal(competing.filter(result => result.status === 'fulfilled').length, 1);
  const refused = competing.find(result => result.status === 'rejected');
  assert.ok(refused?.status === 'rejected' && expectIssue('exists')(refused.reason));
  assert.ok(await fs.stat(join(bundle, 'manifest.json')));
  await fs.mkdir(profile);
  const marker = join(profile, 'keep');
  await fs.writeFile(marker, 'original');
  await assert.rejects(restoreProfileBackup(bundle, profile), expectIssue('exists'));
  assert.equal(await fs.readFile(marker, 'utf8'), 'original');
  await assert.rejects(createProfileBackup(source, join(source, 'nested')), expectIssue('invalid_path'));
  const ordinaryFile = join(root, 'existing');
  await fs.writeFile(ordinaryFile, 'untouched');
  await assert.rejects(createProfileBackup(source, ordinaryFile), expectIssue('exists'));
  assert.equal(await fs.readFile(ordinaryFile, 'utf8'), 'untouched');
});

test('rejects incomplete, escaping, duplicate, oversized and mismatched manifests before creating a profile', async t => {
  const { source, bundle, profile, transcript } = await fixture(t);
  const valid = await createProfileBackup(source, bundle);
  const path = join(bundle, 'manifest.json');
  await fs.writeFile(path, '{"format":');
  await assert.rejects(restoreProfileBackup(bundle, profile), expectIssue('invalid_bundle'));
  const badEntries = ['../state.sqlite', '/state.sqlite', 'state.sqlite:stream', 'sessions\\invalid\\other.jsonl'];
  const setManifest = (mutate: (copy: ProfileBackupManifest) => void) => {
    const copy = structuredClone(valid);
    mutate(copy);
    return fs.writeFile(path, JSON.stringify(copy));
  };
  for (const entryPath of badEntries) {
    await setManifest(copy => { copy.files[0].path = entryPath; });
    await assert.rejects(restoreProfileBackup(bundle, profile), expectIssue('invalid_bundle'), entryPath);
  }
  await setManifest(copy => { copy.files.push(copy.files[0]); });
  await assert.rejects(restoreProfileBackup(bundle, profile), expectIssue('invalid_bundle'));
  await setManifest(copy => { copy.files[0].sizeBytes = 2 ** 32; });
  await assert.rejects(restoreProfileBackup(bundle, profile), expectIssue('limit'));
  await fs.writeFile(path, JSON.stringify(valid));
  const history = join(bundle, ...transcript);
  const changed = await fs.readFile(history);
  changed[changed.length - 4] ^= 0x01;
  await fs.writeFile(history, changed);
  await assert.rejects(restoreProfileBackup(bundle, profile), expectIssue('invalid_bundle'));
  await assert.rejects(fs.stat(profile), { code: 'ENOENT' });
});

test('refuses links and files outside the declared backup payload', async t => {
  const { root, source, bundle, profile, transcript } = await fixture(t);
  await createProfileBackup(source, bundle);
  const extra = join(bundle, 'Cookies');
  await fs.writeFile(extra, 'unlisted data');
  await assert.rejects(restoreProfileBackup(bundle, profile), expectIssue('invalid_bundle'));
  await fs.unlink(extra);
  const sessionDir = join(bundle, ...transcript.slice(0, -1));
  await fs.rename(sessionDir, join(root, 'linked-session'));
  await fs.symlink(join(root, 'linked-session'), sessionDir, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(restoreProfileBackup(bundle, profile), expectIssue('invalid_path'));
  await assert.rejects(fs.stat(profile), { code: 'ENOENT' });
  await fs.unlink(join(source, 'state.sqlite'));
  await fs.link(join(bundle, 'state.sqlite'), join(source, 'state.sqlite'));
  await assert.rejects(createProfileBackup(source, join(root, 'hardlink-backup')), expectIssue('invalid_bundle'));
});

test('restoration rolls back created payload after verification, mutation or cancellation failures', async t => {
  const { source, bundle, profile, root, transcript } = await fixture(t);
  await createProfileBackup(source, bundle);
  await assert.rejects(restoreProfileBackup(bundle, profile, {
    validateSnapshot() { throw new Error('schema validation failed'); },
  }), expectIssue('invalid_bundle'));
  await assert.rejects(fs.stat(profile), { code: 'ENOENT' });

  const incomplete = join(root, 'incomplete');
  await assert.rejects(restoreProfileBackup(bundle, incomplete, {
    async validateSnapshot() {
      await fs.writeFile(join(incomplete, 'foreign'), 'created independently');
      throw new Error('schema validation failed');
    },
  }), expectIssue('invalid_bundle'));
  assert.deepEqual((await fs.readdir(incomplete)).sort(), [INCOMPLETE_PROFILE_RESTORE, 'foreign']);
  assert.equal(await fs.readFile(join(incomplete, 'foreign'), 'utf8'), 'created independently');

  const cancellation = new AbortController();
  await assert.rejects(restoreProfileBackup(bundle, profile, {
    signal: cancellation.signal,
    validateSnapshot() { cancellation.abort(); },
  }), expectIssue('cancelled'));
  await assert.rejects(fs.stat(profile), { code: 'ENOENT' });

  const originalOpen = fs.open;
  const mocked = t.mock.method(fs, 'open', async (...args: Parameters<typeof originalOpen>) => {
    if (typeof args[0] === 'string' && relative(args[0], join(profile, INCOMPLETE_PROFILE_RESTORE)) === '') {
      const history = join(bundle, ...transcript);
      const bytes = await fs.readFile(history);
      bytes[bytes.length - 4] ^= 0x01;
      await fs.writeFile(history, bytes);
    }
    return originalOpen(...args);
  });
  // Propagate the identical fake into Node's named imports under the portable ESM loader.
  syncBuiltinESMExports();
  try {
    await assert.rejects(restoreProfileBackup(bundle, profile), expectIssue('invalid_bundle'));
    await assert.rejects(fs.stat(profile), { code: 'ENOENT' });
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }
});
