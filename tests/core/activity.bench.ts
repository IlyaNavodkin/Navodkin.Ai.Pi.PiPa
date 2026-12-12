import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { release, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { PiActivity } from '../../packages/contracts';
import { Store } from '../../packages/core/store';

const activities: PiActivity[] = [
  { kind: 'thinking', stage: 'start' },
  { kind: 'thinking', stage: 'end', durationMs: 200 },
  { kind: 'usage', input: 1900, output: 172, cacheRead: 1200, cacheWrite: 0 },
  { kind: 'tool', id: 'tool-1', name: 'read', status: 'running' },
  { kind: 'tool', id: 'tool-1', name: 'read', status: 'succeeded' },
  { kind: 'tool', id: 'tool-2', name: 'grep', status: 'running' },
  { kind: 'tool', id: 'tool-2', name: 'grep', status: 'succeeded' },
  { kind: 'thinking', stage: 'start' },
  { kind: 'thinking', stage: 'end', durationMs: 250 },
  { kind: 'usage', input: 2870, output: 266, cacheRead: 1830, cacheWrite: 0 },
];

function timed<T>(samples: number[], work: () => T): T {
  const start = performance.now();
  const value = work();
  samples.push(performance.now() - start);
  return value;
}

function summary(samples: number[]) {
  const ordered = [...samples].sort((a, b) => a - b);
  const percentile = (fraction: number) => Number(ordered[Math.ceil(ordered.length * fraction) - 1].toFixed(3));
  return { samples: ordered.length, p50Ms: percentile(.5), p95Ms: percentile(.95), maxMs: percentile(1) };
}

function journalMode(filename: string): string {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    return String(db.prepare('PRAGMA journal_mode').get()?.journal_mode);
  } finally {
    db.close();
  }
}

function main(): void {
  const tempRoot = realpathSync(tmpdir());
  const profile = mkdtempSync(join(tempRoot, 'pi-pa-activity-bench-'));
  let store: Store | undefined;
  try {
    const filename = join(profile, 'state.sqlite');
    store = new Store(filename);
    const database = store;
    assert.equal(journalMode(filename), 'wal');

    function writeTurn(conversationId: string, requestId: string, record: (turnId: string) => void): void {
      const { turn } = database.enqueue(conversationId, requestId, 'Review this local project and summarize the findings.');
      database.state(turn.id, 'running');
      record(turn.id);
      database.append(turn.id, 'Completed a representative local read.\n'.repeat(20));
      database.state(turn.id, 'succeeded');
    }

    const chatIds: string[] = [];
    for (let projectIndex = 0; projectIndex < 8; projectIndex++) {
      const project = database.project(join(profile, `project-${projectIndex}`), `Project ${projectIndex}`);
      for (let chatIndex = 0; chatIndex < 2; chatIndex++) chatIds.push(database.newConversation(project.id).id);
    }
    for (const chatId of chatIds) {
      for (let turnIndex = 0; turnIndex < 6; turnIndex++) writeTurn(chatId, `preload-${turnIndex}`, () => undefined);
    }
    for (let index = 0; index < 4; index++) {
      writeTurn(chatIds[index], `warmup-${index}`, turnId => {
        for (const activity of activities) database.recordActivity(turnId, activity);
      });
      database.snapshot();
    }

    const writes: number[] = [];
    const snapshots: number[] = [];
    const newTurns = 40;
    for (let index = 0; index < newTurns; index++) {
      writeTurn(chatIds[index % chatIds.length], `measured-${index}`, turnId => {
        for (const activity of activities) {
          const event = timed(writes, () => database.recordActivity(turnId, activity));
          assert.ok(event);
          if (writes.length % 5 === 0) timed(snapshots, () => database.snapshot());
        }
      });
    }
    console.log(JSON.stringify({
      runtime: process.version,
      os: `${process.platform} ${release()}`,
      journalMode: 'wal',
      projects: 8,
      chats: chatIds.length,
      turnsBeforeMeasurements: chatIds.length * 6 + 4,
      turnsAdded: newTurns,
      activityEventsPerTurn: activities.length,
      thinkingBatchesPerTurn: 2,
      write: summary(writes),
      fullSnapshot: summary(snapshots),
    }, null, 2));
  } finally {
    store?.close();
    const resolved = realpathSync(profile);
    assert.equal(dirname(resolved), tempRoot);
    rmSync(resolved, { recursive: true, force: true, maxRetries: 3 });
  }
}

main();
