// Проверяет, что настоящее расширение pi-pa загружается в SDK-сессию через
// additionalExtensionPaths и его инструменты объявляются модели.
// Заодно фиксирует зависимость расширения от process.cwd().
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import fixtureModule from '../pi/r04.cjs';
import { openSdkSession, watchdog } from './harness.mjs';

const { createPiFixture } = fixtureModule;
const extension = resolve('dist/packages/pi-adapter/src/project-tools-extension.js');

async function main() {
  const stopWatchdog = watchdog(90_000, 'extension');
  const base = resolve(tmpdir());
  const root = await mkdtemp(join(base, 'pi-pa-extension-sdk-'));
  let fixture;
  let session;
  const previousCwd = process.cwd();
  const previousTools = process.env.PI_PA_PROJECT_TOOLS;
  try {
    fixture = await createPiFixture(root, { toolDefinitions: true });
    const cwd = join(root, 'project');
    process.env.PI_PA_PROJECT_TOOLS = 'edit,write';
    const opened = await openSdkSession({
      cwd, agentDir: fixture.environment.PI_CODING_AGENT_DIR, tools: ['read', 'edit', 'write'],
      sessionDir: join(root, 'session'), extensionPaths: [extension],
    });
    session = opened.session;

    const registered = session.getAllTools().map((tool) => tool.name).sort();
    console.log('в реестре сессии:', registered.join(','));
    assert.ok(registered.includes('edit') && registered.includes('write'), 'расширение не зарегистрировало инструменты');

    // tools задаёт и допуск, и стартовую активацию — как --tools у RPC-пути.
    const activeAtStart = session.getActiveToolNames().sort();
    console.log('активны при старте:', activeAtStart.join(','));
    assert.deepEqual(activeAtStart, ['edit', 'read', 'write']);

    // Расширение читает process.cwd(): в worker на одну сессию это надо обеспечить.
    process.chdir(cwd);

    // Ask: сужение до чтения на живой сессии.
    session.setActiveToolsByName(['read']);
    const askRun = session.prompt('read only');
    const askCall = await fixture.waitFor(1);
    const askTools = askCall.tools.map((tool) => tool.name).sort();
    console.log('провайдер в Ask:', askTools.join(','));
    assert.deepEqual(askTools, ['read']);
    askCall.reply('read done');
    await askRun;

    // Work: возврат инструментов расширения внутри допуска.
    session.setActiveToolsByName(['read', 'edit', 'write']);
    const workRun = session.prompt('write a file');
    const workCall = await fixture.waitFor(2);
    const workTools = workCall.tools.map((tool) => tool.name).sort();
    console.log('провайдер в Work:', workTools.join(','));
    assert.deepEqual(workTools, ['edit', 'read', 'write']);
    workCall.reply('done');
    await workRun;

    assert.equal(fixture.count, 2);

    console.log('PASS: расширение pi-pa работает внутри SDK-сессии.');
  } finally {
    session?.dispose();
    process.chdir(previousCwd);
    if (previousTools === undefined) delete process.env.PI_PA_PROJECT_TOOLS;
    else process.env.PI_PA_PROJECT_TOOLS = previousTools;
    await fixture?.close();
    stopWatchdog();
    if (dirname(root) === base && basename(root).startsWith('pi-pa-extension-sdk-')) {
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

main().catch((error) => {
  console.error('FAIL:', error?.message ?? error);
  process.exitCode = 1;
});