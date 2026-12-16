import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { BROWSER_INPUT_CAPABILITY, BROWSER_NAVIGATION_CAPABILITY, BROWSER_TOOL_CAPABILITY,
  type AgentDefinition, type AgentSettings, type Conversation, type Project, type Snapshot } from '../../packages/contracts';
import type { BrowserBridge } from '../../packages/core/browser-bridge';
import { Core } from '../../packages/core/core';
import { Store } from '../../packages/core/store';

const first: AgentSettings = {
  name: 'Ревизор', description: 'Проверяет проект', avatar: 'grid', avatarTone: 'dusk',
  model: 'test-provider/model', thinking: 'low', instructions: 'Проверяйте файлы.',
  piTools: ['read'], mcpTools: [],
};

test('ordinary chats lazily start Pi with their pinned reading or opt-in project tools after restart', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'pipa-agents-'));
  const opened: Array<{ agent?: AgentSettings; cwd: string }> = [];
  const projectTools = ['read', 'edit', 'write', ...(process.platform === 'win32' ? ['powershell'] : process.platform === 'darwin' ? ['bash'] : [])];
  const newer = { ...first, model: 'default', instructions: 'Другая инструкция.', piTools: projectTools };
  const loadCore = () => new Core(profile, async options => {
    opened.push({ agent: options.agent, cwd: options.cwd });
    return { async prompt() { return { status: 'succeeded' }; }, async abort() {}, async close() {} };
  }, () => undefined);
  let core = loadCore();
  try {
    const stored = await core.handle({ type: 'agent.save', id: 'reviewer', expectedVersion: 0, settings: first }) as AgentDefinition;
    const published = await core.handle({ type: 'agent.publish', id: stored.id, expectedVersion: stored.draftVersion }) as AgentDefinition;
    const { id } = published.revisions[0];
    const project = await core.handle({ type: 'project.create', root: profile }) as Project;
    await assert.rejects(core.handle({ type: 'conversation.create', projectId: project.id, agentRevisionId: 'demo-reviewer-1' }));
    const chat = await core.handle({ type: 'conversation.create', projectId: project.id, agentRevisionId: id }) as Conversation;
    assert.deepEqual(opened, []);
    const second = await core.handle({
      type: 'agent.save', id: stored.id, expectedVersion: stored.draftVersion,
      settings: newer,
    }) as AgentDefinition;
    assert.deepEqual(second.draft.piTools, projectTools);
    const republished = await core.handle({ type: 'agent.publish', id: stored.id, expectedVersion: second.draftVersion }) as AgentDefinition;
    const newRevision = republished.revisions.at(-1)!;
    assert.notEqual(newRevision.id, id);
    const editingChat = await core.handle({ type: 'conversation.create', projectId: project.id, agentRevisionId: newRevision.id }) as Conversation;
    await core.close();
    core = loadCore();

    const snapshot = await core.handle({ type: 'snapshot' }) as Snapshot;
    assert.equal(snapshot.conversations[0].agentRevisionId, id);
    assert.deepEqual(opened, []);
    await core.handle({ type: 'turn.send', requestId: 'first-turn', conversationId: chat.id, message: 'Hello' });
    await setImmediate();
    await core.handle({ type: 'turn.send', requestId: 'editing-turn', conversationId: editingChat.id, message: 'Hello' });
    await setImmediate();
    assert.deepEqual(opened, [{ agent: first, cwd: project.root }, { agent: newer, cwd: project.root }]);
  } finally {
    await core.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('the Core rejects tools outside the supported runtime and coalesces model metadata requests', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'pipa-agent-policy-'));
  let loads = 0;
  const core = new Core(profile, async () => { throw new Error('Chat session is not needed'); }, () => undefined, async () => {
    loads++;
    await setImmediate();
    return [{ id: 'test-provider/model', name: 'Local metadata fixture', thinking: true }];
  });
  try {
    const save = { type: 'agent.save', id: 'policy-test', expectedVersion: 0 } as const;
    await assert.rejects(core.handle({ ...save, settings: { ...first, piTools: ['sh'] } }), /инструменты/i);
    if (process.platform !== 'darwin') {
      await assert.rejects(core.handle({ ...save, settings: { ...first, piTools: ['bash'] } }), /macOS/i);
    }
    if (process.platform !== 'win32') {
      await assert.rejects(core.handle({ ...save, settings: { ...first, piTools: ['powershell'] } }), /Windows/);
    }
    await assert.rejects(core.handle({ ...save, settings: { ...first, mcpTools: ['external'] } }), /MCP/);
    await assert.rejects(core.handle({ ...save, settings: { ...first, piTools: [BROWSER_INPUT_CAPABILITY] } }), /просмотр вкладки/);
    const saved = await core.handle({ ...save, settings: { ...first, piTools: ['read', BROWSER_NAVIGATION_CAPABILITY] } }) as AgentDefinition;
    assert.deepEqual(saved.draft.piTools, ['read']);
    const results = await Promise.all([core.handle({ type: 'pi.models.list' }), core.handle({ type: 'pi.models.list' })]);
    assert.equal(loads, 1);
    assert.deepEqual(results[0], results[1]);
  } finally {
    await core.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('browser grants respect pinned revisions and the platform defaults for ordinary Work', async () => {
  const tmp = await realpath(tmpdir());
  const prefix = 'pipa-agents-browser-';
  const profile = await mkdtemp(join(tmp, prefix));
  const filename = join(profile, 'state.sqlite');
  const browser = { endpoint: '\\\\.\\pipe\\browser-agent-test', token: 'test-token' };
  const leases: Array<Parameters<BrowserBridge['authorize']>[0]> = [];
  const opened: Array<{ tools?: readonly string[]; browser?: typeof browser }> = [];
  let core: Core | undefined;
  try {
    const original = new Store(filename);
    let project: Project;
    let browserOnly: string;
    let legacyBrowser: string;
    let reader: string;
    try {
      project = original.project(profile, 'Project');
      original.saveAgent('reader', 0, first);
      reader = original.publishAgent('reader', 1).revisions[0].id;
      original.saveAgent('browser-only', 0, { ...first, piTools: [BROWSER_TOOL_CAPABILITY] });
      browserOnly = original.publishAgent('browser-only', 1).revisions[0].id;
      original.saveAgent('legacy-browser', 0, { ...first, piTools: [BROWSER_TOOL_CAPABILITY, BROWSER_NAVIGATION_CAPABILITY] });
      legacyBrowser = original.publishAgent('legacy-browser', 1).revisions[0].id;
    } finally { original.close(); }
    core = new Core(profile, async options => {
      opened.push({ tools: options.agent?.piTools, browser: options.browser });
      return { async prompt() { return { status: 'succeeded' }; }, async abort() {}, async close() {} };
    }, () => undefined, undefined, {
      async authorize(scope) {
        leases.push(scope);
        return { env: { PIPA_BROWSER_ENDPOINT: browser.endpoint, PIPA_BROWSER_TOKEN: browser.token }, release() {} };
      },
      async close() {},
    });
    for (const agentRevisionId of [browserOnly, legacyBrowser, reader, undefined]) {
      const chat = await core.handle({ type: 'conversation.create', projectId: project.id, agentRevisionId }) as Conversation;
      await core.handle({ type: 'turn.send', requestId: 'message', conversationId: chat.id, message: 'Hello' });
      await setImmediate();
    }
    const windows = process.platform === 'win32';
    assert.deepEqual(opened, [
      { tools: [BROWSER_TOOL_CAPABILITY], browser },
      { tools: [BROWSER_TOOL_CAPABILITY, BROWSER_NAVIGATION_CAPABILITY], browser },
      { tools: ['read'], browser: undefined },
      windows ? {
        tools: ['read', 'grep', 'find', 'ls', 'edit', 'write', 'powershell', 'ask_human', 'subagent',
          'browser', 'browser_input', 'browser_navigation'],
        browser,
      } : { tools: undefined, browser: undefined },
    ]);
    assert.deepEqual(leases.map(scope => [scope.allowNavigation, scope.allowInput]),
      [[true, false], [true, false], ...(windows ? [[true, true]] : [])]);
  } finally {
    await core?.close();
    const owned = await realpath(profile);
    if (dirname(owned) === tmp && basename(owned).startsWith(prefix)) await rm(owned, { recursive: true, force: true, maxRetries: 3 });
  }
});
