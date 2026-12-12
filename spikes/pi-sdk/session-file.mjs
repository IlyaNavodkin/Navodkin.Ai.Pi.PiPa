// Проверяет совместимость транскриптов: файл, записанный нынешним RPC-путём,
// открывается SDK-сессией и продолжает ту же ветку без потери истории.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import fixtureModule from '../pi/r04.cjs';
import { messageText, openSdkSession, startRpc, watchdog } from './harness.mjs';

const { createPiFixture } = fixtureModule;

async function main() {
  const stopWatchdog = watchdog(90_000, 'session-file');
  const base = resolve(tmpdir());
  const root = await mkdtemp(join(base, 'pi-pa-session-parity-'));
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
    const state = await rpc.send('get_state');
    assert.equal(state.success, true);
    const promptReply = await rpc.send('prompt', { message: 'written by rpc' });
    assert.equal(promptReply.success, true, JSON.stringify(promptReply).slice(0, 400));
    const first = await fixture.waitFor(1);
    first.reply('rpc reply');
    await rpc.waitFor((record) => record.type === 'agent_settled');
    await rpc.close();
    rpc = undefined;

    const files = (await readdir(rpcDir)).filter((name) => name.endsWith('.jsonl'));
    assert.equal(files.length, 1, `транскриптов записано: ${files.length}`);
    const transcript = join(rpcDir, files[0]);
    assert.equal(existsSync(transcript), true, 'RPC не оставил транскрипт');
    console.log('RPC записал транскрипт:', files[0]);

    const opened = await openSdkSession({
      cwd, agentDir: fixture.environment.PI_CODING_AGENT_DIR, tools: ['read'], sessionDir: rpcDir, transcript,
    });
    session = opened.session;
    assert.equal(existsSync(transcript), true, 'транскрипт исчез после открытия');
    const restoredUsers = session.messages.filter((entry) => entry.role === 'user').map((entry) => messageText(entry.content));
    console.log('SDK восстановил сообщений:', session.messages.length, 'пользовательских:', restoredUsers.length);
    assert.deepEqual(restoredUsers, ['written by rpc']);
    if (opened.modelFallbackMessage) console.log('fallback:', opened.modelFallbackMessage);

    // Порядок важен: провайдер отвечает только после reply(), поэтому prompt()
    // нельзя ожидать раньше, чем придёт запрос и мы на него ответим.
    const running = session.prompt('continued by sdk');
    const second = await fixture.waitFor(2);
    const userTexts = second.context.filter((entry) => entry.role === 'user').map((entry) => entry.text);
    assert.deepEqual(userTexts, ['written by rpc', 'continued by sdk']);
    second.reply('sdk reply');
    await running;

    assert.equal(existsSync(transcript), true, 'транскрипт исчез после хода');
    const assistantTexts = second.context.filter((entry) => entry.role === 'assistant').map((entry) => entry.text);
    assert.ok(assistantTexts.includes('rpc reply'), 'история ассистента потерялась');
    console.log('контекст второго запроса, assistant:', JSON.stringify(assistantTexts));
    console.log('PASS: транскрипт RPC открывается и продолжается через SDK.');
  } finally {
    session?.dispose();
    await rpc?.close().catch(() => {});
    await fixture?.close();
    stopWatchdog();
    if (dirname(root) === base && basename(root).startsWith('pi-pa-session-parity-')) {
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

main().catch((error) => {
  console.error('FAIL:', error?.message ?? error);
  process.exitCode = 1;
});