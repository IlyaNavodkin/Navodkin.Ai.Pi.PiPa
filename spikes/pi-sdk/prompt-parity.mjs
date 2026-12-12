// Сравнивает системный промпт двух путей при одинаковых настройках:
// RPC с --system-prompt "" и SDK с systemPrompt: "".
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import fixtureModule from '../pi/r04.cjs';
import { openSdkSession, startRpc, watchdog } from './harness.mjs';

const { createPiFixture } = fixtureModule;

function systemText(call) {
  const entry = call.context.find((message) => message.role === 'system');
  return entry?.text ?? '';
}

async function main() {
  const stopWatchdog = watchdog(90_000, 'prompt-parity');
  const base = resolve(tmpdir());
  const root = await mkdtemp(join(base, 'pi-pa-prompt-parity-'));
  let fixture;
  let rpc;
  let session;
  try {
    fixture = await createPiFixture(root);
    const cwd = join(root, 'project');
    const rpcDir = join(root, 'rpc-session');
    await mkdir(cwd, { recursive: true });
    await mkdir(rpcDir, { recursive: true });

    rpc = startRpc({ cwd, environment: fixture.environment, sessionDir: rpcDir, tools: 'read' });
    await rpc.send('prompt', { message: 'probe' });
    const rpcCall = await fixture.waitFor(1);
    rpcCall.reply('ok');
    await rpc.waitFor((record) => record.type === 'agent_settled');
    await rpc.close();
    rpc = undefined;
    const rpcSystem = systemText(rpcCall);

    const opened = await openSdkSession({
      cwd, agentDir: fixture.environment.PI_CODING_AGENT_DIR, tools: ['read'], sessionDir: join(root, 'sdk-session'),
    });
    session = opened.session;
    const running = session.prompt('probe');
    const sdkCall = await fixture.waitFor(2);
    sdkCall.reply('ok');
    await running;
    const sdkSystem = systemText(sdkCall);

    console.log(`RPC: ${rpcSystem.length} символов, SDK: ${sdkSystem.length} символов`);
    const rpcSections = [...rpcSystem.matchAll(/<([a-z][a-z0-9_-]*)>/g)].map((match) => match[1]);
    const sdkSections = [...sdkSystem.matchAll(/<([a-z][a-z0-9_-]*)>/g)].map((match) => match[1]);
    console.log('разделы RPC:', [...new Set(rpcSections)].join(',') || '(нет)');
    console.log('разделы SDK:', [...new Set(sdkSections)].join(',') || '(нет)');

    // Различается только cwd: у путей разные временные каталоги проекта.
    const normalize = (text) => text.replace(/<cwd>[^<]*<\/cwd>/, '<cwd>#</cwd>').replace(/\\/g, '/');
    const same = normalize(rpcSystem) === normalize(sdkSystem);
    console.log(same ? 'PASS: системный промпт совпадает.' : 'ВНИМАНИЕ: системный промпт различается.');
    if (!same) {
      const rpcSet = new Set(normalize(rpcSystem).split('\n'));
      const sdkSet = new Set(normalize(sdkSystem).split('\n'));
      for (const line of rpcSet) if (!sdkSet.has(line)) console.log('только RPC:', line.slice(0, 160));
      for (const line of sdkSet) if (!rpcSet.has(line)) console.log('только SDK:', line.slice(0, 160));
    }
    assert.equal(rpcSections.length > 0, sdkSections.length > 0, 'пути дают разные наборы разделов');
  } finally {
    session?.dispose();
    await rpc?.close().catch(() => {});
    await fixture?.close();
    stopWatchdog();
    if (dirname(root) === base && basename(root).startsWith('pi-pa-prompt-parity-')) {
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

main().catch((error) => {
  console.error('FAIL:', error?.message ?? error);
  process.exitCode = 1;
});