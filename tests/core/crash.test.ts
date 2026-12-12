import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import type { Snapshot } from '../../packages/contracts';
import { Core } from '../../packages/core/core';

for (const stage of ['prepare', 'dispatch', 'supplement', 'compact', 'retire', 'fork'] as const) {
  test(`recovers after the Core process is killed during ${stage}`, { timeout: 5000 }, async () => {
    const profile = await mkdtemp(join(tmpdir(), 'pi-pa-crash-'));
    const child = fork(join(__dirname, 'crash-worker.js'), [profile, stage], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const exited = once(child, 'exit');
    let core: Core | undefined;
    try {
      const step = await Promise.race([
        once(child, 'message', { signal: AbortSignal.timeout(3000) }).then(([message]) => message),
        exited.then(() => { throw new Error('Crash worker stopped before reaching the fixture barrier.'); }),
      ]);
      assert.equal(step, stage === 'prepare' ? 'prepared' : stage === 'dispatch' ? 'dispatched' : stage);
      assert.ok(child.kill('SIGKILL'));
      await exited;
      let prompts = 0;
      let unexpectedReplay = 0;
      core = new Core(profile, async () => ({
        async prompt() { prompts++; return { status: 'succeeded' }; },
        async sendInFlight() { unexpectedReplay++; return 'delivered'; },
        async compact() { unexpectedReplay++; return 'succeeded'; },
        async abort() {},
        async close() {},
      }), () => undefined, undefined, undefined, undefined, async () => { unexpectedReplay++; });
      await setImmediate();
      const { turns, conversations } = await core.handle({ type: 'snapshot' }) as Snapshot;
      if (stage === 'supplement' || stage === 'compact') {
        assert.deepEqual(turns.map(turn => turn.status), [stage === 'compact' ? 'succeeded' : 'interrupted', 'interrupted']);
        assert.equal(turns[1].targetTurnId, stage === 'supplement' ? turns[0].id : undefined);
        assert.equal(turns[1].operation, stage === 'compact' ? 'compact' : undefined);
      } else if (stage === 'retire') {
        assert.deepEqual(turns.map(turn => turn.status), ['succeeded']);
        assert.equal(conversations[0].runtimeBlocked, true);
        assert.equal(conversations[0].config, undefined);
        await assert.rejects(core.handle({ type: 'turn.send', requestId: 'must-not-start', conversationId: conversations[0].id, message: 'check' }), /остановка .*не подтверждена/i);
      } else if (stage === 'fork') {
        assert.deepEqual(turns.map(turn => turn.status), ['succeeded']);
        assert.equal(conversations.length, 1);
        assert.deepEqual(await core.handle({ type: 'conversation.fork', requestId: 'crash-fork', conversationId: conversations[0].id }),
          { status: 'unknown', error: 'Ветвление Pi не подтверждено. Исходный чат остаётся доступен.' });
      } else {
        assert.deepEqual(turns.map(turn => turn.status), [stage === 'prepare' ? 'succeeded' : 'interrupted']);
      }
      assert.equal(prompts, stage === 'prepare' ? 1 : 0);
      assert.equal(unexpectedReplay, 0);
      if (stage === 'dispatch') assert.equal(turns[0].text, 'persisted before process termination');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
      await core?.close();
      await rm(profile, { recursive: true, force: true, maxRetries: 3 });
    }
  });
}
