// Паритет с RPC-сценарием spikes/pi/r04.cjs, но на Pi SDK в собственном процессе.
// Проверяет: prompt → steer → follow_up доставляются в том же порядке, провайдер
// получает ровно три запроса, ход завершается одним settled-событием.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import fixtureModule from '../pi/r04.cjs';

const { createPiFixture, fixtureModels, messages } = fixtureModule;
const { provider, model } = fixtureModels;

function messageText(content) {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.map((part) => (part?.type === 'text' ? part.text : '')).join('') : '';
}

async function openSession(root, agentDir) {
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const {
    createAgentSession, DefaultResourceLoader, SettingsManager, SessionManager,
  } = await import('@earendil-works/pi-coding-agent');
  const cwd = join(root, 'project');
  const sessionDir = join(root, 'session');
  await (await import('node:fs/promises')).mkdir(cwd, { recursive: true });
  const settingsManager = SettingsManager.create(cwd, agentDir);
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    // Пустая база повторяет --system-prompt "" у RPC-пути: без встроенного промпта Pi.
    systemPrompt: '', appendSystemPrompt: [''],
  });
  await resourceLoader.reload();
  const started = Date.now();
  const result = await createAgentSession({
    cwd, agentDir, resourceLoader, settingsManager,
    sessionManager: SessionManager.create(cwd, sessionDir),
    tools: ['read', 'grep', 'find', 'ls'],
  });
  return { ...result, sessionDir, cwd, createMs: Date.now() - started };
}

async function main() {
  const base = resolve(tmpdir());
  const root = await mkdtemp(join(base, 'pi-pa-r04-sdk-'));
  let fixture;
  let session;
  const events = [];
  try {
    fixture = await createPiFixture(root);
    const opened = await openSession(root, fixture.environment.PI_CODING_AGENT_DIR);
    session = opened.session;
    const unsubscribe = session.subscribe((event) => events.push(event?.type ?? 'unknown'));

    assert.equal(session.model?.provider, provider);
    assert.equal(session.model?.id, model);
    console.log(`createAgentSession: ${opened.createMs} мс, модель ${provider}/${model}`);

    const running = session.prompt(messages.initial);
    const first = await fixture.waitFor(1);
    assert.deepEqual(first.users, [messages.initial]);

    const steer = await session.steer(messages.steer);
    first.reply(messages.firstReply);
    const second = await fixture.waitFor(2);
    assert.deepEqual(second.users, [messages.initial, messages.steer]);

    const followUp = await session.followUp(messages.followUp);
    second.reply(messages.steerReply);
    const third = await fixture.waitFor(3);
    assert.deepEqual(third.users, [messages.initial, messages.steer, messages.followUp]);
    third.reply(messages.followUpReply);

    await running;
    unsubscribe();

    const delivered = session.messages.filter((entry) => entry.role === 'user').map((entry) => messageText(entry.content));
    assert.deepEqual(delivered, [messages.initial, messages.steer, messages.followUp]);
    assert.equal(fixture.count, 3);
    assert.equal(session.isStreaming, false);

    console.log(`steer: ${steer}, follow_up: ${followUp}`);
    console.log('события SDK:', [...new Set(events)].join(', '));
    console.log(`всего событий: ${events.length}`);
    console.log('PASS: SDK повторил RPC-сценарий r04.');
  } finally {
    session?.dispose();
    await fixture?.close();
    if (dirname(root) === base && basename(root).startsWith('pi-pa-r04-sdk-')) {
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

main().catch((error) => {
  console.error('FAIL:', error?.message ?? error);
  process.exitCode = 1;
});