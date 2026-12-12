import assert from 'node:assert/strict';
import test from 'node:test';
import { createDraftAgent, equalAgentFields, equalSettings } from '../../apps/desktop/renderer/agents/agent-config';
import { publishDraft } from './agent-fixture';
import { skillMessages } from '../../apps/desktop/renderer/agents/skill-messages';

const originalId = 'a'.repeat(64);
const changedId = 'b'.repeat(64);
const snapshotId = 'c'.repeat(64);

test('agent drafts detect changes to selected skill IDs and preserve legacy empty selections', () => {
  const { draft } = createDraftAgent();
  assert.equal(equalSettings(draft, { ...draft, skillCandidateIds: [] }), true);
  assert.equal(equalSettings(draft, { ...draft, skillCandidateIds: [originalId] }), false);
  assert.equal(equalSettings({ ...draft, skillCandidateIds: [originalId, changedId] },
    { ...draft, skillCandidateIds: [changedId, originalId] }), true);
  assert.equal(equalSettings({ ...draft, skillCandidateIds: [originalId] },
    { ...draft, skillCandidateIds: [changedId] }), false);
});

test('draft candidate IDs differ from pinned snapshots even with identical agent fields', () => {
  const { draft } = createDraftAgent();
  const choice = { ...draft, name: 'Test', skillCandidateIds: [originalId] };
  const snapshotIds = [snapshotId];
  const revision = publishDraft(choice, snapshotIds);
  assert.equal(equalAgentFields(choice, revision.settings), true);
  assert.equal(equalSettings(choice, revision.settings), false);
  snapshotIds.push(changedId);
  assert.deepEqual(revision.settings.skillSnapshotIds, [snapshotId]);
});

test('both locales distinguish skill sources, manual invocation and a global snapshot revocation', () => {
  for (const labels of Object.values(skillMessages)) {
    assert.equal(new Set(Object.values(labels.source)).size, 4);
    assert.match(labels.previewSkill('inspect-fixture'), /inspect-fixture/);
    assert.match(labels.revokeSkill('inspect-fixture'), /inspect-fixture/);
    assert.match(labels.manual, /ручной|Manual/);
    assert.match(labels.revokeHint, /во всех ревизиях|every revision/);
    assert.notEqual(labels.status.disabled, labels.status.unavailable);
  }
});
