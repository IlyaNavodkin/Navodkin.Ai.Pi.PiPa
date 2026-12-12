import assert from 'node:assert/strict'
import test from 'node:test'
import { BROWSER_INPUT_CAPABILITY, BROWSER_TOOL_CAPABILITY } from '../../packages/contracts'
import { createDraftAgent } from '../../apps/desktop/renderer/agents/agent-config'
import { publishDraft } from './agent-fixture'

test('new production agent drafts enable browsing independently of managed input', () => {
  const production = createDraftAgent({ browser: true })
  assert.ok(production.draft.piTools.includes(BROWSER_TOOL_CAPABILITY))
  assert.ok(!production.draft.piTools.includes(BROWSER_INPUT_CAPABILITY))
  assert.ok(!createDraftAgent().draft.piTools.includes(BROWSER_TOOL_CAPABILITY))
})

test('publishing a draft keeps the operator’s explicit browser setting', () => {
  const draft = createDraftAgent({ browser: true }).draft
  const disabled = { ...draft, piTools: draft.piTools.filter(tool => tool !== BROWSER_TOOL_CAPABILITY) }
  assert.ok(!publishDraft(disabled).settings.piTools.includes(BROWSER_TOOL_CAPABILITY))
  assert.ok(draft.piTools.includes(BROWSER_TOOL_CAPABILITY))
})

test('project tools require explicit draft selection and remain pinned in the published revision', () => {
  const draft = createDraftAgent({ browser: true }).draft
  const projectTools = ['edit', 'write', 'powershell']
  assert.ok(projectTools.every(tool => !draft.piTools.includes(tool)))
  const enabled = { ...draft, piTools: [...draft.piTools, ...projectTools] }
  const revision = publishDraft(enabled)
  enabled.piTools.pop()
  assert.deepEqual(revision.settings.piTools, ['read', BROWSER_TOOL_CAPABILITY, ...projectTools])
})
