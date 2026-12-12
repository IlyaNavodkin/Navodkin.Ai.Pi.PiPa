import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import type { Conversation, ConversationForkResult, Project, Snapshot, Turn } from '../../packages/contracts';
import { Core } from '../../packages/core/core';
import type { PiInFlightResult, PiTurnResult } from '../../packages/pi-adapter/src';

test('forks finished history into one new chat and excludes messages queued after the fork started', async () => {
  const profile = mkdtempSync(join(tmpdir(), 'pi-pa-chat-fork-'));
  const runs: ReturnType<typeof Promise.withResolvers<PiTurnResult>>[] = [];
  const supplement = Promise.withResolvers<PiInFlightResult>();
  const clone = Promise.withResolvers<void>();
  const cloning = Promise.withResolvers<{ sourceDir: string; targetDir: string }>();
  let clones = 0;
  let sourceClosed = false;
  const core = new Core(profile, async () => ({
    prompt(_message, delta) {
      delta('Pi reply retained');
      const run = Promise.withResolvers<PiTurnResult>();
      runs.push(run);
      return run.promise;
    },
    canSendInFlight: () => true,
    sendInFlight() { return supplement.promise; },
    async abort() {},
    async close() {
      sourceClosed = true;
      for (const run of runs) run.resolve({ status: 'cancelled' });
    },
  }), () => undefined, undefined, undefined, undefined, options => {
    clones++;
    assert.equal(sourceClosed, true);
    cloning.resolve(options);
    return clone.promise;
  });

  try {
    const project = await core.handle({ type: 'project.create', root: profile }) as Project;
    const source = await core.handle({ type: 'conversation.create', projectId: project.id }) as Conversation;
    const fork = { type: 'conversation.fork', conversationId: source.id, requestId: 'fork' } as const;
    const empty = await core.handle(fork) as ConversationForkResult;
    assert.ok(empty.status === 'failed');
    assert.match(empty.error, /первого/i);
    const send = { type: 'turn.send', conversationId: source.id, requestId: 'primary', message: 'start' } as const;
    const first = await core.handle(send) as Turn;
    const busy = await core.handle(fork) as ConversationForkResult;
    assert.ok(busy.status === 'failed');
    assert.match(busy.error, /свободный чат/i);
    await setImmediate();
    await core.handle({ ...send, message: 'clarification', requestId: 'clarification', inputMode: 'steer', targetTurnId: first.id });
    supplement.resolve('delivered');
    runs[0].resolve({ status: 'succeeded' });
    await setImmediate();

    const result = core.handle(fork) as Promise<ConversationForkResult>;
    const replay = core.handle(fork) as Promise<ConversationForkResult>;
    const { sourceDir, targetDir } = await cloning.promise;
    assert.equal(basename(sourceDir), source.id);
    await core.handle({ ...send, requestId: 'new-source-turn', message: 'queued after fork' });
    assert.equal(runs.length, 1);
    clone.resolve();

    const finished = await result;
    assert.ok(finished.status === 'succeeded');
    assert.deepEqual(await replay, finished);
    assert.deepEqual(await core.handle(fork), finished);
    assert.equal(basename(targetDir), finished.conversation.id);
    assert.equal(clones, 1);
    assert.notEqual(finished.conversation.id, source.id);
    const snapshot = await core.handle({ type: 'snapshot', conversationId: finished.conversation.id }) as Snapshot;
    assert.deepEqual(snapshot.turns.map(turn => [turn.message, turn.text]), [['start', 'Pi reply retained'], ['clarification', '']]);
    assert.equal(snapshot.turns[1].targetTurnId, snapshot.turns[0].id);
    assert.notEqual(snapshot.turns[0].id, first.id);
  } finally {
    clone.resolve();
    await core.close();
    rmSync(profile, { recursive: true, force: true });
  }
});

test('preserves a lost fork outcome after restart without creating a visible half chat or replaying clone', async () => {
  const profile = mkdtempSync(join(tmpdir(), 'pi-pa-chat-fork-'));
  let attempts = 0;
  const makeCore = () => new Core(profile, async () => ({
    async prompt() { return { status: 'succeeded' }; }, async abort() {}, async close() {},
  }), () => undefined, undefined, undefined, undefined, async () => { attempts++; throw new Error('RPC disconnected.'); });
  const core = makeCore();
  let restarted: Core | undefined;
  try {
    const project = await core.handle({ type: 'project.create', root: profile }) as Project;
    const source = await core.handle({ type: 'conversation.create', projectId: project.id }) as Conversation;
    await core.handle({ type: 'turn.send', conversationId: source.id, requestId: 'first', message: 'first' });
    await setImmediate();
    const fork = { type: 'conversation.fork', conversationId: source.id, requestId: 'fork' } as const;
    const failure = await core.handle(fork) as ConversationForkResult;
    assert.equal(failure.status, 'unknown');
    await core.close();
    restarted = makeCore();
    assert.deepEqual(await restarted.handle(fork), failure);
    const snapshot = await restarted.handle({ type: 'snapshot' }) as Snapshot;
    assert.equal(snapshot.conversations.length, 1);
    assert.equal(snapshot.conversations[0].id, source.id);
    assert.equal(attempts, 1);
  } finally {
    await restarted?.close();
    await core.close();
    rmSync(profile, { recursive: true, force: true });
  }
});
