import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import type { Conversation, Project, Snapshot } from '../../packages/contracts';
import { Core } from '../../packages/core/core';
import type { PiTurnResult } from '../../packages/pi-adapter/src';

test('evicts an idle Pi while another conversation still streams and reopens the same transcript directory', { timeout: 5000 }, async () => {
  const profile = mkdtempSync(join(tmpdir(), 'pi-pa-chat-sessions-'));
  const sessions: Array<{
    sessionDir: string;
    completion: ReturnType<typeof Promise.withResolvers<PiTurnResult>>;
    closed: boolean;
    delta?: (text: string) => void;
  }> = [];
  const firstExited = new AbortController();
  const core = new Core(profile, async ({ sessionDir }) => {
    const current: (typeof sessions)[number] = { sessionDir, completion: Promise.withResolvers<PiTurnResult>(), closed: false };
    sessions.push(current);
    return {
      prompt(_message, delta) { current.delta = delta; return current.completion.promise; },
      async abort() { current.completion.resolve({ status: 'cancelled' }); },
      async close() {
        current.closed = true;
        current.completion.resolve({ status: 'cancelled' });
        if (sessions[0] === current) firstExited.abort();
      },
    };
  }, () => undefined, undefined, undefined, 30);
  try {
    const project = await core.handle({ type: 'project.create', root: profile }) as Project;
    const a = await core.handle({ type: 'conversation.create', projectId: project.id }) as Conversation;
    const b = await core.handle({ type: 'conversation.create', projectId: project.id }) as Conversation;
    const send = (conversationId: string, requestId: string) => core.handle({ type: 'turn.send', conversationId, requestId, message: requestId });
    await Promise.all([send(a.id, 'a one'), send(b.id, 'b one')]);
    await setImmediate();
    assert.deepEqual(sessions.map(session => basename(session.sessionDir)), [a.id, b.id]);
    sessions[0].completion.resolve({ status: 'succeeded' });
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), 2000);
    try { await once(firstExited.signal, 'abort', { signal: deadline.signal }); }
    finally { clearTimeout(timer); }
    assert.equal(sessions[1].closed, false);
    sessions[1].delta?.('still streaming');
    await send(a.id, 'a two');
    await setImmediate();
    assert.equal(sessions[2].sessionDir, sessions[0].sessionDir);
    const { turns } = await core.handle({ type: 'snapshot' }) as Snapshot;
    assert.deepEqual(turns.map(turn => [turn.status, turn.text]), [['succeeded', ''], ['running', 'still streaming'], ['running', '']]);
  } finally {
    await core.close();
    rmSync(profile, { recursive: true, force: true });
  }
});
