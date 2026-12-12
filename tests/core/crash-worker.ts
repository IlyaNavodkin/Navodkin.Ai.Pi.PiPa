import { Core } from '../../packages/core/core';
import { setImmediate } from 'node:timers/promises';
import type { Conversation, Project, Turn } from '../../packages/contracts';
import type { PiSession, PiTurnResult } from '../../packages/pi-adapter/src';

const profile = process.argv[2];
const stage = process.argv[3];
const paused = Promise.withResolvers<PiSession>();
const core = new Core(profile, () => {
  if (stage === 'prepare') {
    process.send?.('prepared');
    return paused.promise;
  }
  return Promise.resolve({
    async prompt(_message, delta): Promise<PiTurnResult> {
      if (stage === 'compact' || stage === 'retire' || stage === 'fork') return { status: 'succeeded' };
      if (stage === 'dispatch') delta('persisted before process termination');
      return new Promise(() => {});
    },
    canSendInFlight: () => true,
    async sendInFlight() {
      process.send?.('supplement');
      return new Promise(() => {});
    },
    async compact() {
      process.send?.('compact');
      return new Promise(() => {});
    },
    async abort() {},
    async close() {
      if (stage !== 'retire') return;
      process.send?.('retire');
      await new Promise(() => {});
    },
  });
}, event => {
  if (event.type === 'turn' && event.turn.text) process.send?.('dispatched');
}, async () => [{ id: 'fixture/model', name: 'Model', thinking: false }], undefined, undefined, async () => {
  process.send?.('fork');
  await new Promise(() => {});
});

void (async () => {
  const project = await core.handle({ type: 'project.create', root: profile }) as Project;
  const chat = await core.handle({ type: 'conversation.create', projectId: project.id }) as Conversation;
  const turn = await core.handle({ type: 'turn.send', requestId: 'crash-fixture', conversationId: chat.id, message: 'hello' }) as Turn;
  await setImmediate();
  if (stage === 'supplement') {
    await core.handle({ type: 'turn.send', requestId: 'crash-steer', conversationId: chat.id, message: 'continue', inputMode: 'steer', targetTurnId: turn.id });
  }
  if (stage === 'compact') await core.handle({ type: 'conversation.compact', requestId: 'crash-compact', conversationId: chat.id });
  if (stage === 'retire') await core.handle({ type: 'conversation.config', conversationId: chat.id, expectedVersion: 0, model: 'fixture/model', thinking: 'off' });
  if (stage === 'fork') await core.handle({ type: 'conversation.fork', requestId: 'crash-fork', conversationId: chat.id });
})();
