import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createProfileBackup, ProfileBackupError, restoreProfileBackup } from '../../packages/core/profile-backup';
import { snapshotProfile, validateBackupStage } from '../../packages/core/profile-snapshot';
import { SkillCatalog } from '../../packages/core/skill-catalog';
import { Store } from '../../packages/core/store';

const hash = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex');
const skillStore = 'skill-snapshots';
const invalid = (error: unknown) => error instanceof ProfileBackupError && error.code === 'invalid_bundle';

async function folder(t: TestContext, prefix: string, beforeRemove?: () => void) {
  const temp = await realpath(tmpdir()), path = await mkdtemp(join(temp, prefix));
  t.after(() => {
    beforeRemove?.();
    return rm(path, { recursive: true, force: true, maxRetries: 3 });
  });
  return path;
}

async function pinned(profile: string, name: string, disabled = false) {
  const contents = new Map([
    ['SKILL.md', Buffer.from(`---\nname: ${name}\ndescription: Check pinned skill backup.\n---\nOriginal skill.\n`)],
    ['notes/checklist.txt', Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from('Check exact bytes.\r\n')])],
    ['notes/empty.txt', Buffer.alloc(0)],
  ]);
  const manifest = { metadata: { name, description: 'Check pinned skill backup.', source: 'pi-user' }, files: [...contents].map(([path, bytes]) =>
    ({ path, sha256: hash(bytes), size: bytes.length })) };
  const id = hash(JSON.stringify(['pipa-skill-snapshot-v1', manifest]));
  const root = join(profile, skillStore, id);
  for (const [path, bytes] of contents) {
    const file = join(root, name, ...path.split('/'));
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
  await writeFile(join(root, 'manifest.json'), JSON.stringify(manifest));
  if (disabled) await writeFile(join(root, 'disabled'), '');
  return { id, root, contents, name };
}

async function fixture(t: TestContext) {
  let database: Store | undefined;
  const profile = await folder(t, 'pi-pa-skills-bkup-', () => database?.close());
  const stage = await validateBackupStage(await folder(t, 'pi-pa-backup-stage-'));
  const [active, disabled, orphan] = await Promise.all([
    pinned(profile, 'active-review'), pinned(profile, 'disabled-review', true), pinned(profile, 'orphan-review'),
  ]);
  const sqlite = join(profile, 'state.sqlite'), result = join(profile, 'restored'), bundle = join(profile, 'bundle');
  const store = new Store(sqlite);
  database = store;
  const agentId = randomUUID();
  store.saveAgent(agentId, 0, {
    name: 'Reviewer', description: 'Fixture', avatar: 'grid', avatarTone: 'dusk',
    model: 'default', thinking: 'default', instructions: 'Fixture', piTools: ['read'], mcpTools: [],
    skillCandidateIds: ['1'.repeat(64), '2'.repeat(64)],
  });
  store.publishAgent(agentId, 1, undefined, [active.id, disabled.id]);
  return { store, profile, stage, active, disabled, orphan, result, bundle };
}

test('backup and restore preserve exact pinned package bytes and revocation without copying unreferenced skills', async t => {
  const { store, profile, stage, active, disabled, orphan, result, bundle } = await fixture(t);
  await snapshotProfile(profile, stage, store, store.artifacts);
  assert.deepEqual((await readdir(join(stage, skillStore))).sort(), [active.id, disabled.id].sort());
  assert.equal((await lstat(join(stage, skillStore, disabled.id, 'disabled'))).size, 0);
  const manifest = await createProfileBackup(stage, bundle);
  assert.equal(manifest.version, 2);
  assert.equal(manifest.files.length, 10);
  assert.deepEqual(await restoreProfileBackup(bundle, result), manifest);
  assert.deepEqual((await new SkillCatalog(result).snapshots([active.id, disabled.id])).map(item => item.status), ['enabled', 'disabled']);
  const [resolved] = await new SkillCatalog(result).resolve([active.id], randomUUID());
  assert.equal(resolved.name, active.name);
  for (const [path, bytes] of active.contents) assert.deepEqual(await readFile(join(dirname(resolved.filePath), ...path.split('/'))), bytes);
  await assert.rejects(new SkillCatalog(result).resolve([disabled.id], randomUUID()));
  await assert.rejects(lstat(join(result, skillStore, orphan.id)), { code: 'ENOENT' });
});

test('tampered package, manifest omissions, symlinks, and missing pinned sources fail closed', async t => {
  const { store, profile, stage, active, disabled, result, bundle } = await fixture(t);
  await snapshotProfile(profile, stage, store, store.artifacts);
  const manifest = await createProfileBackup(stage, bundle);
  const target = join(bundle, skillStore, active.id, active.name, 'SKILL.md');
  const original = await readFile(target), path = join(bundle, 'manifest.json');
  const changed = Buffer.from(original); changed[changed.length - 4] ^= 1;
  await writeFile(target, changed);
  // Matching outer digests cannot override the inner pinned revision.
  await writeFile(path, JSON.stringify({ ...manifest, files: manifest.files.map(entry =>
    entry.path.endsWith(`/${active.name}/SKILL.md`) ? { ...entry, sha256: hash(changed) } : entry) }));
  await assert.rejects(restoreProfileBackup(bundle, result), invalid);
  await writeFile(target, original);
  await writeFile(path, JSON.stringify({ ...manifest, files: manifest.files.filter(entry => !entry.path.includes(disabled.id)) }));
  const missing = join(bundle, skillStore, disabled.id);
  await rm(missing, { recursive: true });
  await assert.rejects(restoreProfileBackup(bundle, result), invalid);
  await writeFile(path, JSON.stringify(manifest));
  await symlink(disabled.root, missing, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(restoreProfileBackup(bundle, result), invalid);
  await assert.rejects(lstat(result), { code: 'ENOENT' });

  await unlink(join(active.root, active.name, 'SKILL.md'));
  const newStage = await validateBackupStage(await folder(t, 'pi-pa-backup-stage-'));
  await assert.rejects(snapshotProfile(profile, newStage, store, store.artifacts), /снимки скиллов/);
});
