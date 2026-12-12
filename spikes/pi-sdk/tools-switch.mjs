// Проверяет обещание ADR-029: активный набор инструментов меняется на живой сессии,
// провайдер видит новый набор в следующем запросе, процесс и сессия те же,
// а расширение набора сверх допуска сессии невозможно.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import fixtureModule from '../pi/r04.cjs';

const { createPiFixture } = fixtureModule;

async function main() {
  const base = resolve(tmpdir());
  const root = await mkdtemp(join(base, 'pi-pa-tools-sdk-'));
  let fixture;
  let session;
  try {
    fixture = await createPiFixture(root, { toolDefinitions: true });
    const agentDir = fixture.environment.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const { createAgentSession, DefaultResourceLoader, SettingsManager, SessionManager } =
      await import('@earendil-works/pi-coding-agent');
    const cwd = join(root, 'project');
    const sessionDir = join(root, 'session');
    await mkdir(cwd, { recursive: true });
    const settingsManager = SettingsManager.create(cwd, agentDir);
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir, settingsManager,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      systemPrompt: '', appendSystemPrompt: [''],
    });
    await resourceLoader.reload();

    // Полный набор опубликованной ревизии — потолок.
    const started = await createAgentSession({
      cwd, agentDir, resourceLoader, settingsManager,
      sessionManager: SessionManager.create(cwd, sessionDir),
      tools: ['read', 'grep', 'find', 'ls', 'write', 'edit'],
    });
    session = started.session;
    const sessionId = session.sessionId;
    const pid = process.pid;

    const declared = session.state.tools.map((tool) => tool.name).sort();
    console.log('объявлено при старте:', declared.join(','));
    assert.deepEqual(declared, ['edit', 'find', 'grep', 'ls', 'read', 'write']);

    // Work: полный набор.
    session.subscribe(() => {});
    const workRun = session.prompt('work turn');
    const workCall = await fixture.waitFor(1);
    workCall.reply('reply 1');
    await workRun;
    const workTools = workCall.tools.map((tool) => tool.name).sort();
    console.log('провайдер в Work:', workTools.join(','));

    // Ask: сужение на живой сессии.
    session.setActiveToolsByName(['read', 'grep', 'find', 'ls']);
    const afterAsk = session.getActiveToolNames().sort();
    console.log('активно после Ask:', afterAsk.join(','));
    assert.deepEqual(afterAsk, ['find', 'grep', 'ls', 'read']);
    assert.equal(session.sessionId, sessionId, 'сессия пересоздана');
    assert.equal(process.pid, pid);

    const askRun = session.prompt('ask turn');
    const askCall = await fixture.waitFor(2);
    askCall.reply('reply 2');
    await askRun;
    const askTools = askCall.tools.map((tool) => tool.name).sort();
    console.log('провайдер в Ask:', askTools.join(','));
    assert.deepEqual(askTools, ['find', 'grep', 'ls', 'read']);

    // Попытка расширить сверх допуска сессии должна быть отброшена.
    session.setActiveToolsByName(['read', 'grep', 'find', 'ls', 'powershell']);
    const afterExpansion = session.getActiveToolNames().sort();
    console.log('после попытки добавить powershell:', afterExpansion.join(','));
    assert.deepEqual(afterExpansion, ['find', 'grep', 'ls', 'read']);

    // Возврат в Work внутри потолка.
    session.setActiveToolsByName(['read', 'grep', 'find', 'ls', 'write', 'edit']);
    const workAgainRun = session.prompt('work again');
    const workAgainCall = await fixture.waitFor(3);
    workAgainCall.reply('reply 3');
    await workAgainRun;
    const backTools = workAgainCall.tools.map((tool) => tool.name).sort();
    console.log('провайдер после возврата в Work:', backTools.join(','));
    assert.deepEqual(backTools, ['edit', 'find', 'grep', 'ls', 'read', 'write']);

    assert.equal(fixture.count, 3);
    console.log('PASS: режим меняет набор для провайдера на живой сессии; потолок допуска держит.');
  } finally {
    session?.dispose();
    await fixture?.close();
    if (dirname(root) === base && basename(root).startsWith('pi-pa-tools-sdk-')) {
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

main().catch((error) => {
  console.error('FAIL:', error?.message ?? error);
  process.exitCode = 1;
});