import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import type { AgentDefinition, Conversation, Project, Snapshot, Turn } from '../../packages/contracts';
import { Core } from '../../packages/core/core';
import { SkillCatalog } from '../../packages/core/skill-catalog';
import type { PiTurnResult } from '../../packages/pi-adapter/src';

test('Ask retains frozen instruction/skill context, and revoked snapshots fence new input to its running Pi session', async t => {
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, 'pi-pa-skill-runtime-'));
  const candidateId = 'a'.repeat(64);
  const snapshotId = 'b'.repeat(64);
  const snapshot = Promise.withResolvers<string[]>();
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<PiTurnResult>();
  const complete = Promise.withResolvers<void>();
  let revoked = false;
  let supplements = 0;
  const publication = t.mock.method(SkillCatalog.prototype, 'publish', () => snapshot.promise);
  t.mock.method(SkillCatalog.prototype, 'resolve', async () => {
    if (revoked) throw new Error('The snapshot was revoked');
    return [{ name: 'review', filePath: join(root, 'SKILL.md') }];
  });
  t.mock.method(SkillCatalog.prototype, 'disable', async () => {
    revoked = true;
    return { id: snapshotId, name: 'review', description: 'Review', source: 'pi-user', status: 'disabled' } as const;
  });
  const core = new Core(root, async ({ skills, agent, mode }) => {
    assert.equal(mode, 'ask');
    assert.equal(agent?.instructions, 'Keep the published instruction.');
    assert.deepEqual(agent?.piTools, ['read']);
    assert.deepEqual(skills?.map(skill => skill.name), ['review']);
    return {
      prompt: () => { started.resolve(); return finish.promise; },
      canSendInFlight: () => true,
      async sendInFlight() { supplements++; return 'delivered'; },
      async abort() { finish.resolve({ status: 'cancelled' }); },
      async close() { finish.resolve({ status: 'cancelled' }); },
    };
  }, event => { if (event.type === 'turn' && event.turn.status === 'succeeded') complete.resolve(); });
  try {
    const agentId = randomUUID();
    const draft = await core.handle({ type: 'agent.save', id: agentId, expectedVersion: 0, settings: {
      name: 'Review', description: '', model: 'default', thinking: 'default', avatar: 'initials', avatarTone: 'iris',
      instructions: 'Keep the published instruction.', piTools: ['read', 'write'], mcpTools: [], skillCandidateIds: [candidateId],
    } }) as AgentDefinition;
    const request = { type: 'agent.publish', id: agentId, expectedVersion: draft.draftVersion } as const;
    const first = core.handle(request);
    const duplicate = core.handle(request);
    assert.equal(publication.mock.callCount(), 1);
    snapshot.resolve([snapshotId]);
    const [published, replay] = await Promise.all([first, duplicate]) as AgentDefinition[];
    assert.deepEqual(published, replay);
    assert.deepEqual(published.revisions[0].settings.skillSnapshotIds, [snapshotId]);
    assert.equal(published.revisions[0].settings.skillCandidateIds, undefined);

    const project = await core.handle({ type: 'project.create', root }) as Project;
    const chat = await core.handle({ type: 'conversation.create', projectId: project.id,
      agentRevisionId: published.revisions[0].id }) as Conversation;
    await core.handle({ type: 'conversation.mode', conversationId: chat.id, expectedVersion: 0, mode: 'ask' });
    const primary = await core.handle({ type: 'turn.send', conversationId: chat.id, requestId: randomUUID(),
      message: '/skill:review Current task' }) as Turn;
    await started.promise;
    await core.handle({ type: 'skill.disable', snapshotId });
    for (const inputMode of ['steer', 'follow_up'] as const) {
      await assert.rejects(core.handle({ type: 'turn.send', conversationId: chat.id, requestId: randomUUID(),
        targetTurnId: primary.id, inputMode, message: 'Continue the active task' }), /ход ещё не принимает/);
    }
    assert.equal(supplements, 0);
    finish.resolve({ status: 'succeeded' });
    await complete.promise;
    const history = await core.handle({ type: 'snapshot', conversationId: chat.id }) as Snapshot;
    assert.equal(history.turns.length, 1);
    assert.equal(history.turns[0].status, 'succeeded');
  } finally {
    snapshot.resolve([snapshotId]);
    finish.resolve({ status: 'cancelled' });
    await core.close();
    const directory = await realpath(root);
    if (dirname(directory) === base && basename(directory).startsWith('pi-pa-skill-runtime-')) {
      await rm(directory, { recursive: true, force: true });
    }
  }
});
