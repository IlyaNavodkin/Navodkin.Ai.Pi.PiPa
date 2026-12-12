// Снимает фактическую форму событий AgentSession для протокола worker'а:
// одно событие каждого типа, обрезанное до читаемого размера.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import fixtureModule from '../pi/r04.cjs';
import { openSdkSession, watchdog } from './harness.mjs';

const { createPiFixture } = fixtureModule;

function shape(value, depth = 0) {
  if (value === null || typeof value !== 'object') return value;
  if (depth > 2) return Array.isArray(value) ? '[…]' : '{…}';
  if (Array.isArray(value)) return value.slice(0, 2).map((item) => shape(item, depth + 1));
  const output = {};
  for (const [key, entry] of Object.entries(value).slice(0, 12)) output[key] = shape(entry, depth + 1);
  return output;
}

async function main() {
  const stopWatchdog = watchdog(90_000, 'events');
  const base = resolve(tmpdir());
  const root = await mkdtemp(join(base, 'pi-pa-events-sdk-'));
  let fixture;
  let session;
  try {
    fixture = await createPiFixture(root, { toolDefinitions: true });
    const cwd = join(root, 'project');
    const opened = await openSdkSession({
      cwd, agentDir: fixture.environment.PI_CODING_AGENT_DIR, tools: ['read'], sessionDir: join(root, 'session'),
    });
    session = opened.session;
    await writeFile(join(cwd, 'note.txt'), 'probe\n', 'utf8');

    const seen = new Map();
    const order = [];
    session.subscribe((event) => {
      const type = event?.type ?? 'unknown';
      if (!seen.has(type)) {
        seen.set(type, shape(event));
        order.push(type);
      }
    });

    const running = session.prompt('read note.txt');
    const first = await fixture.waitFor(1);
    first.toolCall('call-1', 'read', { path: 'note.txt' });
    const second = await fixture.waitFor(2);
    second.reply('read it');
    await running;

    for (const type of order) console.log(`${type}: ${JSON.stringify(seen.get(type))}`);
    assert.ok(order.includes('tool_execution_end'), 'нет события завершения инструмента');
    console.log(`типов событий за ход: ${order.length}`);
  } finally {
    session?.dispose();
    await fixture?.close();
    stopWatchdog();
    if (dirname(root) === base && basename(root).startsWith('pi-pa-events-sdk-')) {
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

main().catch((error) => {
  console.error('FAIL:', error?.message ?? error);
  process.exitCode = 1;
});