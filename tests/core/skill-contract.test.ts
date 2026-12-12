import assert from 'node:assert/strict';
import test from 'node:test';
import { AGENT_PI_TOOLS, isDesktopRequest } from '../../packages/contracts';
import { MAX_AGENT_SKILLS, isSkillName } from '../../packages/contracts/skills';

const id = '498ec220-1dec-499f-88a5-ddf1c2021575';
const candidateId = 'a'.repeat(64);
const settings = { name: 'Проверка', description: '', avatar: 'initials', avatarTone: 'iris',
  model: 'default', thinking: 'default', instructions: '', piTools: [...AGENT_PI_TOOLS], mcpTools: [] };

test('skill requests accept opaque IDs and reject paths and oversized selections', () => {
  assert.ok(isDesktopRequest({ type: 'skill.list', projectId: id }));
  assert.ok(isDesktopRequest({ type: 'skill.preview', candidateId, projectId: id }));
  assert.ok(isDesktopRequest({ type: 'skill.disable', snapshotId: candidateId }));
  assert.equal(isDesktopRequest({ type: 'skill.preview', candidateId: '../SKILL.md' }), false);
  assert.equal(isDesktopRequest({ type: 'skill.list', snapshotIds: Array(MAX_AGENT_SKILLS + 1).fill(candidateId) }), false);
});

test('agent drafts allow candidate IDs but cannot submit snapshot IDs directly', () => {
  const save = (newSettings: unknown) => isDesktopRequest({ type: 'agent.save', id, expectedVersion: 0, settings: newSettings });
  assert.ok(save(settings));
  assert.ok(save({ ...settings, skillCandidateIds: [candidateId] }));
  assert.equal(save({ ...settings, skillCandidateIds: [candidateId, candidateId] }), false);
  assert.equal(save({ ...settings, skillSnapshotIds: [candidateId] }), false);
  assert.ok(isSkillName('lint-project-2'));
  assert.equal(isSkillName('lint--project'), false);
});
