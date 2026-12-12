import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { isDesktopRequest, validFolderName } from '../../packages/contracts';
import { Store } from '../../packages/core/store';

test('project creation accepts a single Windows folder name and rename accepts only a bounded label', () => {
  for (const bad of ['..', '.', 'a/b', 'a\\b', 'C:tmp', 'NUL.txt', 'LPT1', 'A.', 'a ', '\n', 'x*']) {
    assert.equal(validFolderName(bad), false, bad);
  }
  assert.ok(validFolderName('Проект 42'));
  const rename = { type: 'workspace.rename', kind: 'chat', id: 'a', title: 'План' };
  assert.ok(isDesktopRequest(rename));
  for (const title of [' ', 'x'.repeat(121), 'a\nb']) assert.ok(!isDesktopRequest({ ...rename, title }));
  assert.ok(!isDesktopRequest({ ...rename, kind: 'run' }));
  assert.ok(!isDesktopRequest({ type: 'conversation.create', projectId: 'p', mode: 'other' }));
});

test('v37 upgrade preserves old labels and tracks only the first accepted prompt of a new chat', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pipa-titles-'));
  const file = join(dir, 'state.sqlite');
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  const old = new Store(file);
  const project = old.project(dir, 'Original');
  const legacy = old.newConversation(project.id);
  old.close();
  const db = new DatabaseSync(file);
  db.exec('ALTER TABLE conversations DROP COLUMN title_version; PRAGMA user_version=37;');
  db.close();
  const store = new Store(file);
  try {
    store.enqueue(legacy.id, 'old', 'preserve the existing title');
    assert.equal(store.conversation(legacy.id).title, legacy.title);
    store.rename('project', project.id, '  Personal  ');
    assert.deepEqual({...store.project(dir,'Original')}, {...project, title:'Personal'});
    const manual = store.newConversation(project.id);
    store.rename('chat', manual.id, 'Чат 99');
    store.enqueue(manual.id, 'manual', 'keep the chosen label');
    assert.equal(store.conversation(manual.id).title, 'Чат 99');
    const chat = store.newConversation(project.id, undefined, 'ask');
    const message = '  План\n   ' + '🌱'.repeat(70);
    const first = store.enqueue(chat.id, 'first', message);
    assert.equal(first.event?.conversation?.mode, 'ask');
    assert.equal(first.event?.conversation?.title, 'План ' + '🌱'.repeat(54) + '…');
    assert.equal(store.enqueue(chat.id,'first',message).event, undefined);
    const next = store.enqueue(chat.id,'second','Another prompt');
    const around = store.historyPage({type:'chat.history.page',conversationId:chat.id,around:first.turn.id});
    assert.deepEqual(around.turns.map(turn=>turn.id), [first.turn.id,next.turn.id]);
    assert.equal(store.conversation(chat.id).title,first.event?.conversation?.title);
    assert.equal(store.rename('chat',chat.id,'План').title,'План');
    assert.equal(store.conversation(chat.id).titleVersion,2);
  } finally { store.close(); }
});
