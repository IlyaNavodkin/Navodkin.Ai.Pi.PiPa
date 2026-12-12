import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { appendFile, mkdir, readFile, readdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { isCoreRequest, isDesktopRequest, type ProfileBackupRequest } from '../../packages/contracts';
import type { BrowserAnnotation } from '../../packages/contracts/browser';
import { Core } from '../../packages/core/core';
import { Store } from '../../packages/core/store';
import type { PiTurnResult } from '../../packages/pi-adapter/src';

function fixture(t: TestContext, prefix = 'pi-pa-profile-test-'): string {
  const tmp = realpathSync(tmpdir());
  const root = mkdtempSync(join(tmp, prefix));
  t.after(() => {
    const resolved = realpathSync(root);
    assert.equal(dirname(resolved), tmp);
    assert.ok(basename(resolved).startsWith(prefix));
    rmSync(resolved, { recursive: true, force: true, maxRetries: 3 });
  });
  return root;
}

function request(directory: string): ProfileBackupRequest {
  return { type: 'profile.backup.snapshot', directory };
}

async function waitForPi(core: Core, state: 'idle' | 'retiring'): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = await core.handle({ type: 'workspace.diagnostics' });
    assert.ok('pi' in value);
    if (value.pi[state] === 1) return;
    await setTimeout(10);
  }
  assert.fail(`Pi did not reach ${state}`);
}

test('private backup refuses active work, freezes writers and preserves committed SQLite and finalized Pi data', async (t) => {
  const profile = fixture(t);
  const stage = fixture(t, 'pi-pa-backup-stage-');
  const backupRequest = request(stage);
  assert.equal(isDesktopRequest(backupRequest), false);
  assert.equal(isCoreRequest(backupRequest), true);
  assert.equal(isCoreRequest(request(`${stage}\0`)), false);

  const store = new Store(join(profile, 'state.sqlite'));
  const project = store.project(profile, 'Проект');
  const conversation = store.newConversation(project.id);
  const settings = { model: 'registry/model', thinking: 'off' };
  store.configureConversation(conversation.id, 0, settings.model, settings.thinking);
  const annotation: BrowserAnnotation = {
    projectId: project.id, conversationId: conversation.id, tabId: 'tab', documentId: 'doc', url: 'https://example.test/guide',
    title: 'Guide', note: 'Сохранённая заметка', quote: 'Проверяемая цитата',
  };
  const previous = store.enqueue(conversation.id, randomUUID(), 'Сохранённый запрос', [annotation]).turn;
  store.applyConversationConfig(previous.id, { ...settings, version: 1 });
  store.append(previous.id, 'Сохранённый ответ');
  store.state(previous.id, 'succeeded');
  store.close();

  const sessionDir = join(profile, 'sessions', conversation.id);
  const sessionFile = join(sessionDir, 'record.jsonl');
  const original = JSON.stringify({ type: 'session', id: randomUUID(), version: 3, cwd: profile }) + '\n';
  const finalLine = JSON.stringify({ type: 'custom', customType: 'fixture', data: 'Записано при остановке Pi' }) + '\n';
  const orphan = join(profile, 'sessions', randomUUID());
  await mkdir(sessionDir, { recursive: true });
  await mkdir(join(profile, 'Partitions', 'browser', 'Network'), { recursive: true });
  await mkdir(orphan, { recursive: true });
  await writeFile(sessionFile, original);
  await writeFile(join(orphan, 'unregistered.jsonl'), original);
  await writeFile(join(sessionDir, 'auth.json'), 'PI_AUTH_SECRET');
  await writeFile(join(profile, 'auth.json'), 'PROFILE_AUTH_SECRET');
  await writeFile(join(profile, 'Partitions', 'browser', 'Network', 'Cookies'), 'BROWSER_COOKIE_SECRET');

  const completion = Promise.withResolvers<PiTurnResult>();
  const release = Promise.withResolvers<void>();
  let closed = 0;
  const core = new Core(profile, async () => ({
    appliedConfiguration: settings,
    prompt: async (_message, onText) => { onText('Текущий ответ'); return completion.promise; },
    abort: async () => { completion.resolve({ status: 'cancelled' }); },
    close: async () => {
      await release.promise;
      await appendFile(sessionFile, finalLine);
      closed++;
    },
  }), () => {});

  try {
    await core.handle({ type: 'turn.send', conversationId: conversation.id, requestId: randomUUID(), message: 'Текущий запрос' });
    await assert.rejects(core.handle(backupRequest), /активных ходов/);
    assert.deepEqual(await readdir(stage), []);
    completion.resolve({ status: 'succeeded' });
    await waitForPi(core, 'idle');

    const pending = core.handle(backupRequest);
    void pending.catch(() => undefined);
    await waitForPi(core, 'retiring');
    await assert.rejects(core.handle(backupRequest), /уже выполняется/);
    await assert.rejects(core.handle({ type: 'conversation.create', projectId: project.id }), /завершения резервного копирования/);
    assert.deepEqual(await readdir(stage), []);
    const closing = core.close();
    let shutdownFinished = false;
    void closing.then(() => { shutdownFinished = true; });
    await setImmediate();
    assert.equal(shutdownFinished, false);
    release.resolve();
    const result = await pending;
    await closing;
    assert.equal(closed, 1);
    assert.equal(result.kind, 'profile_snapshot');
    assert.deepEqual((await readdir(stage)).sort(), ['sessions', 'state.sqlite']);
    assert.deepEqual(await readdir(join(stage, 'sessions')), [conversation.id]);
    assert.deepEqual(await readdir(join(stage, 'sessions', conversation.id)), ['record.jsonl']);
    assert.equal(await readFile(join(stage, 'sessions', conversation.id, 'record.jsonl'), 'utf8'), original + finalLine);

    const db = new DatabaseSync(join(stage, 'state.sqlite'), { readOnly: true });
    try {
      assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, result.schemaVersion);
      assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    } finally { db.close(); }
    const restored = new Store(join(stage, 'state.sqlite'));
    try {
      const state = restored.snapshot(conversation.id);
      assert.equal(state.conversations.length, 1);
      assert.deepEqual(state.conversations[0].config, { ...settings, version: 1 });
      assert.deepEqual(state.conversations[0].appliedConfig, { ...settings, version: 1 });
      assert.equal(state.turns[0].text, 'Сохранённый ответ');
      assert.deepEqual(state.turns[0].annotations, [annotation]);
      assert.equal(state.turns[1].text, 'Текущий ответ');
      assert.equal(state.turns[1].status, 'succeeded');
    } finally { restored.close(); }
  } finally {
    completion.resolve({ status: 'cancelled' });
    release.resolve();
    await core.close();
  }
});

test('snapshot rejects unsafe or populated staging paths and invalid saved transcripts', async (t) => {
  const profile = fixture(t);
  const stage = fixture(t, 'pi-pa-backup-stage-');
  const occupied = fixture(t, 'pi-pa-backup-stage-');
  const outside = join(profile, 'pi-pa-backup-stage-abcdef');
  await mkdir(outside);
  await writeFile(join(occupied, 'leave.txt'), 'Existing file');
  const store = new Store(join(profile, 'state.sqlite'));
  const project = store.project(profile, 'Проект');
  const chat = store.newConversation(project.id);
  store.close();
  const sessions = join(profile, 'sessions');
  await mkdir(sessions);
  const core = new Core(profile, async () => { assert.fail('Backup started Pi'); }, () => {});
  try {
    await assert.rejects(core.handle(request(outside)), /временную папку/);
    await assert.rejects(core.handle(request(occupied)), /пустую/);
    assert.equal(await readFile(join(occupied, 'leave.txt'), 'utf8'), 'Existing file');
    await symlink(outside, join(sessions, chat.id), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(core.handle(request(stage)), /неподходящий файл сессии Pi/);
    assert.deepEqual(await readdir(stage), []);
    await unlink(join(sessions, chat.id));
    await mkdir(join(sessions, chat.id));
    await writeFile(join(sessions, chat.id, 'auth.jsonl'), '{"apiKey":"PRIVATE_SECRET"}\n');
    await assert.rejects(core.handle(request(stage)), /неподходящий файл сессии Pi/);
    assert.deepEqual(await readdir(stage), []);
  } finally { await core.close(); }
});

test('snapshot explicitly refuses an unresolved durable Pi runtime fence', async (t) => {
  const profile = fixture(t);
  const stage = fixture(t, 'pi-pa-backup-stage-');
  const store = new Store(join(profile, 'state.sqlite'));
  const project = store.project(profile, 'Проект');
  const chat = store.newConversation(project.id);
  store.setConversationRuntimeFence(chat.id, 'blocked');
  store.close();
  const core = new Core(profile, async () => { assert.fail('Backup started Pi'); }, () => {});
  try {
    await assert.rejects(core.handle(request(stage)), /остановка процесса Pi не подтверждена/);
    assert.deepEqual(await readdir(stage), []);
  } finally { await core.close(); }
});
