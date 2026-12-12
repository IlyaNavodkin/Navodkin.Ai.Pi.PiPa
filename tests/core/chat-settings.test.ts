import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { isDesktopRequest, type Conversation, type Project, type Snapshot, type TurnEvent } from '../../packages/contracts';
import { Core } from '../../packages/core/core';
import type { PiTurnResult } from '../../packages/pi-adapter/src';

const firstModel = { id: 'fixture/first', name: 'First', thinking: true };
const secondModel = { id: 'fixture/second', name: 'Second', thinking: false };

test('model settings are versioned, isolated per chat, and applied at the next verified Pi startup', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pi-pa-chat-settings-'));
  const opened: Array<{ model: string; thinking: string } | undefined> = [];
  const events: TurnEvent[] = [];
  const prompts: string[] = [];
  const closed = Promise.withResolvers<void>();
  let stopping = false;
  const state = (core: Core) => core.handle({ type: 'snapshot' }) as Promise<Snapshot>;
  const makeCore = () => new Core(directory, async ({ configuration }) => {
    opened.push(configuration);
    return {
      appliedConfiguration: configuration && { model: configuration.model, thinking: configuration.thinking === 'default' ? 'off' : configuration.thinking },
      async prompt(message) { prompts.push(message); return { status: 'succeeded' }; },
      async abort() {},
      async close() { if (stopping) await closed.promise; },
    };
  }, event => { if (event.type === 'turn') events.push(event); }, async () => [firstModel, secondModel]);
  const core = makeCore();
  let reopened: Core | undefined;
  try {
    const project = await core.handle({ type: 'project.create', root: directory }) as Project;
    const chat = await core.handle({ type: 'conversation.create', projectId: project.id }) as Conversation;
    const other = await core.handle({ type: 'conversation.create', projectId: project.id }) as Conversation;
    const command = { type: 'conversation.config', conversationId: chat.id, expectedVersion: 0, model: firstModel.id, thinking: 'low' } as const;
    assert.ok(isDesktopRequest(command));
    assert.equal(isDesktopRequest({ ...command, thinking: 'unsupported' }), false);
    await assert.rejects(core.handle({ ...command, model: secondModel.id }), /не поддерживает/i);
    await assert.rejects(core.handle({ ...command, model: 'unknown/model' }), /доступную модель/i);
    const saved = await core.handle(command) as Conversation;
    assert.deepEqual(saved.config, { version: 1, model: firstModel.id, thinking: 'low' });
    assert.equal(saved.appliedConfig, undefined);
    assert.deepEqual(await core.handle(command), saved);
    await assert.rejects(core.handle({ ...command, thinking: 'off' }), /уже изменились/i);
    assert.equal(opened.length, 0);

    const send = { type: 'turn.send', conversationId: chat.id, requestId: 'first', message: 'one' } as const;
    await core.handle(send);
    await setImmediate();
    assert.deepEqual(events.find(event => event.conversation?.appliedConfig)?.conversation?.appliedConfig, saved.config);
    assert.deepEqual((await state(core)).conversations.at(0)?.appliedConfig, saved.config);
    assert.equal((await state(core)).conversations.find(item => item.id === other.id)?.config, undefined);
    assert.deepEqual(opened, [{ model: firstModel.id, thinking: 'low' }]);

    stopping = true;
    const saving = core.handle({ ...command, expectedVersion: 1, model: secondModel.id, thinking: 'default' });
    await setImmediate();
    assert.deepEqual((await state(core)).conversations.at(0)?.appliedConfig, saved.config);
    await core.handle({ ...send, requestId: 'second', message: 'two' });
    assert.deepEqual(prompts, ['one']);
    closed.resolve();
    await saving;
    await setImmediate();
    assert.deepEqual(prompts, ['one', 'two']);
    assert.deepEqual((await state(core)).conversations.at(0)?.appliedConfig, { version: 2, model: secondModel.id, thinking: 'off' });
    await core.close();

    reopened = makeCore();
    const restored = (await state(reopened)).conversations.at(0);
    assert.deepEqual(restored?.config, { version: 2, model: secondModel.id, thinking: 'default' });
    assert.deepEqual(restored.appliedConfig, { version: 2, model: secondModel.id, thinking: 'off' });
  } finally {
    closed.resolve();
    await reopened?.close();
    await core.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('rejects a config change while Pi is busy and does not prompt with unverified settings', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pi-pa-chat-settings-'));
  const active = Promise.withResolvers<PiTurnResult>();
  let promptCount = 0;
  const core = new Core(directory, async () => ({
    appliedConfiguration: { model: 'unexpected/model', thinking: 'off' },
    prompt() { promptCount++; return active.promise; },
    async abort() {},
    async close() { active.resolve({ status: 'cancelled' }); },
  }), () => undefined, async () => [firstModel]);
  try {
    const project = await core.handle({ type: 'project.create', root: directory }) as Project;
    const chat = await core.handle({ type: 'conversation.create', projectId: project.id }) as Conversation;
    const command = { type: 'conversation.config', conversationId: chat.id, expectedVersion: 0, model: firstModel.id, thinking: 'low' } as const;
    const send = { type: 'turn.send', conversationId: chat.id, requestId: 'first', message: 'one' } as const;
    await core.handle(send);
    await assert.rejects(core.handle(command), /активного хода/i);
    active.resolve({ status: 'succeeded' });
    await setImmediate();
    await core.handle(command);
    await core.handle({ ...send, requestId: 'two' });
    await setImmediate();
    const snapshot = await core.handle({ type: 'snapshot' }) as Snapshot;
    assert.equal(snapshot.turns.at(-1)?.status, 'failed');
    assert.match(snapshot.turns.at(-1)?.error ?? '', /не подтвердил/i);
    assert.equal(snapshot.conversations[0]?.appliedConfig, undefined);
    assert.equal(promptCount, 1);
  } finally {
    await core.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('does not open a replacement for a chat when the previous Pi exit cannot be confirmed', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pi-pa-chat-settings-'));
  const closing = Promise.withResolvers<void>();
  const events: TurnEvent[] = [];
  let opened = 0;
  const makeCore = () => new Core(directory, async () => {
    opened++;
    return {
      async prompt() { return { status: 'succeeded' }; },
      async abort() {},
      close() { return closing.promise; },
    };
  }, event => { if (event.type === 'turn') events.push(event); }, async () => [firstModel]);
  const core = makeCore();
  let reopened: Core | undefined;
  try {
    const project = await core.handle({ type: 'project.create', root: directory }) as Project;
    const chat = await core.handle({ type: 'conversation.create', projectId: project.id }) as Conversation;
    const send = { type: 'turn.send', conversationId: chat.id, requestId: 'first', message: 'one' } as const;
    await core.handle(send);
    await setImmediate();
    const change = core.handle({ type: 'conversation.config', conversationId: chat.id, expectedVersion: 0, model: firstModel.id, thinking: 'low' });
    await setImmediate();
    await core.handle({ ...send, requestId: 'already queued' });
    closing.reject(new Error('Previous process did not exit'));
    assert.deepEqual(await change, { ...chat, title: 'one', titleVersion: 1, runtimeBlocked: true });
    assert.equal(events.at(-1)?.conversation?.runtimeBlocked, true);
    await assert.rejects(core.handle({ ...send, requestId: 'new' }), /остановка .*не подтверждена/i);
    await core.close();

    reopened = makeCore();
    const snapshot = await reopened.handle({ type: 'snapshot' }) as Snapshot;
    assert.equal(snapshot.conversations[0]?.runtimeBlocked, true);
    assert.deepEqual(snapshot.turns.map(turn => turn.status), ['succeeded', 'queued']);
    assert.equal(opened, 1);
  } finally {
    closing.resolve();
    await reopened?.close();
    await core.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
