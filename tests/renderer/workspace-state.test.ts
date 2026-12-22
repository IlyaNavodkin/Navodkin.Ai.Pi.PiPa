import assert from 'node:assert/strict';
import test from 'node:test';
import { initialWorkspace, updateWorkspace } from '../../apps/desktop/renderer/workspace-state';
import type { Conversation, Project, Snapshot, Turn } from '../../packages/contracts';

const existingProject: Project = { id: 'existing-project', root: 'C:\\existing', title: 'Первый проект' };
const newProject: Project = { id: 'new-project', root: 'C:\\new', title: 'Новый проект' };
const existingChat: Conversation = { id: 'existing-chat', projectId: existingProject.id, title: 'Первый чат' };
const newChat: Conversation = { id: 'new-chat', projectId: newProject.id, title: 'Новый чат' };
const running: Turn = { id: 'new-turn', conversationId: newChat.id, message: 'Запрос', text: 'Часть ответа', status: 'running', error: null };

test('an earlier workspace snapshot retains the project and chat belonging to a newer streamed turn', () => {
  const earlier: Snapshot = { projects: [existingProject], conversations: [existingChat], turns: [], watermark: 7 };
  let state = updateWorkspace(initialWorkspace, { type: 'snapshot', snapshot: earlier });
  state = updateWorkspace(state, { type: 'project', project: newProject });
  state = updateWorkspace(state, { type: 'event', event: { type: 'turn', seq: 8, turn: running, conversation: newChat } });
  state = updateWorkspace(state, { type: 'snapshot', snapshot: earlier });

  assert.deepEqual(state.snapshot.projects, [existingProject, newProject]);
  assert.deepEqual(state.snapshot.conversations, [existingChat, newChat]);
  assert.deepEqual(state.snapshot.turns, [running]);
  assert.deepEqual([...state.seqByTurn], [[running.id, 8]]);
});

test('a same-watermark initial response preserves project and chat creation before any turn seeds the event log', () => {
  let state = updateWorkspace(initialWorkspace, { type: 'project', project: newProject });
  state = updateWorkspace(state, { type: 'conversation', conversation: newChat });
  state = updateWorkspace(state, { type: 'snapshot', snapshot: initialWorkspace.snapshot });

  assert.deepEqual(state.snapshot, { projects: [newProject], conversations: [newChat], turns: [], watermark: 0 });
});

test('snapshots maintain confirmed settings, runtime blocking and turn sequence deduplication', () => {
  const config = { version: 2, model: 'provider/model', thinking: 'low' };
  const configured: Conversation = { ...newChat, config, appliedConfig: config, runtimeBlocked: true };
  const withSettings: Snapshot = { projects: [newProject], conversations: [configured], turns: [], watermark: 7 };
  let state = updateWorkspace(initialWorkspace, { type: 'snapshot', snapshot: withSettings });
  state = updateWorkspace(state, { type: 'event', event: { type: 'turn', seq: 8, turn: running } });

  const incoming = { ...withSettings, conversations: [{ ...newChat, config }], turns: [{ ...running, text: '' }] };
  state = updateWorkspace(state, { type: 'snapshot', snapshot: incoming });
  assert.deepEqual(state.snapshot.conversations, [configured]);
  assert.deepEqual(state.snapshot.turns, [running]);
  assert.equal(updateWorkspace(state, { type: 'event', event: { type: 'turn', seq: 8, turn: { ...running, text: '' } } }), state);

  const completed: Turn = { ...running, text: 'Часть ответа и остаток', status: 'succeeded' };
  state = updateWorkspace(state, { type: 'event', event: { type: 'turn', seq: 9, turn: completed } });
  const refreshed = { ...withSettings, turns: [completed], watermark: 9 };
  state = updateWorkspace(state, { type: 'snapshot', snapshot: refreshed });
  assert.deepEqual(state.snapshot, refreshed);
  assert.equal(state.seqByTurn.size, 0);
  assert.equal(updateWorkspace(state, { type: 'snapshot', snapshot: incoming }), state);
  assert.equal(updateWorkspace(state, { type: 'event', event: { type: 'turn', seq: 8, turn: running } }), state);
});

test('a recovered queue cannot be blocked again by stale events, command results or refreshed snapshots', () => {
  const pending: Conversation = { ...newChat, queueRecoveryVersion: 1, runtimeBlocked: true,
    queueRecovery: { turnIds: [running.id], worker: 'pending' } };
  const recovered: Conversation = { ...newChat, queueRecoveryVersion: 2 };
  const before = { projects: [newProject], conversations: [pending], turns: [], watermark: 7 };
  let state = updateWorkspace(initialWorkspace, { type: 'snapshot', snapshot: before });
  state = updateWorkspace(state, { type: 'event', event: { type: 'conversation.queue_recovery', seq: 9, conversation: recovered } });
  assert.deepEqual(state.snapshot.conversations, [recovered]);
  assert.equal(state.snapshot.watermark, 7);
  state = updateWorkspace(state, { type: 'event', event: { type: 'turn', seq: 8, turn: running, conversation: pending } });
  assert.deepEqual(state.snapshot.turns, [running]);
  state = updateWorkspace(state, { type: 'conversation', conversation: pending });
  state = updateWorkspace(state, { type: 'event', event: { type: 'conversation.queue_recovery', seq: 8, conversation: pending } });
  state = updateWorkspace(state, { type: 'snapshot', snapshot: before });
  state = updateWorkspace(state, { type: 'snapshot', snapshot: before, refreshSettings: true });
  assert.deepEqual(state.snapshot.conversations, [recovered]);

  const nextRecovery: Conversation = { ...pending, queueRecoveryVersion: 3,
    queueRecovery: { turnIds: ['next-turn'], worker: 'unverified' } };
  state = updateWorkspace(state, { type: 'event', event: { type: 'conversation.queue_recovery', seq: 10, conversation: nextRecovery } });
  state = updateWorkspace(state, { type: 'conversation', conversation: recovered });
  state = updateWorkspace(state, { type: 'snapshot', snapshot: { ...before, conversations: [recovered] }, refreshSettings: true });
  state = updateWorkspace(state, { type: 'snapshot', snapshot: {
    ...before, conversations: [{ ...newChat, queueRecoveryVersion: 3 }],
  }, refreshSettings: true });
  assert.deepEqual(state.snapshot.conversations, [nextRecovery]);
});

test('a delayed response cannot overwrite a verified worker stop or a new recovery version', () => {
  const pending: Conversation = { ...newChat, queueRecoveryVersion: 1, runtimeBlocked: true,
    queueRecovery: { turnIds: [running.id], worker: 'pending' } };
  const stopped: Conversation = { ...newChat, queueRecoveryVersion: 2,
    queueRecovery: { turnIds: [running.id], worker: 'stopped' } };
  const before = { projects: [newProject], conversations: [pending], turns: [], watermark: 7 };
  let state = updateWorkspace(initialWorkspace, { type: 'snapshot', snapshot: before });
  state = updateWorkspace(state, { type: 'event', event: { type: 'conversation.queue_recovery', seq: 9, conversation: stopped } });
  state = updateWorkspace(state, { type: 'event', event: { type: 'conversation.queue_recovery', seq: 8, conversation: pending } });
  state = updateWorkspace(state, { type: 'conversation', conversation: newChat });
  assert.deepEqual(state.snapshot.conversations, [stopped]);
  const recovered: Conversation = { ...newChat, queueRecoveryVersion: 3 };
  state = updateWorkspace(state, { type: 'snapshot', snapshot: { ...before, conversations: [recovered], watermark: 10 } });
  assert.deepEqual(state.snapshot.conversations, [recovered]);
});
