const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const { createPiFixture, startRpc } = require('./r04.cjs');

const oldMarker = 'PIPA_COMPACT_OLD';
const oldText = `${oldMarker} ${'old local fixture context '.repeat(300)}`.trim();
const recentText = `PIPA_COMPACT_RECENT ${'recent local fixture context '.repeat(24)}`.trim();
const summaryText = 'PIPA_COMPACT_SUMMARY';
const nextText = 'PIPA_COMPACT_NEXT';
const summaryInstruction = 'PIPA_COMPACT_SUMMARY_INSTRUCTION';
const compaction = { enabled: false, keepRecentTokens: 32 };

function verifyProjectedContext({ context }) {
  assert.ok(context.some(({ text }) => text.includes(summaryText)));
  assert.ok(context.some(({ text }) => text.includes(recentText)));
  assert.ok(context.some(({ text }) => text.includes(nextText)));
  assert.equal(context.some(({ text }) => text.includes(oldMarker)), false);
}

async function main() {
  const base = resolve(tmpdir());
  const root = await mkdtemp(join(base, 'pi-pa-compact-'));
  let fixture;
  let rpc;
  try {
    fixture = await createPiFixture(root, { compaction });
    rpc = startRpc(root, fixture.environment);
    await rpc.send('get_state');
    const empty = await rpc.request('compact');
    assert.equal(empty.success, false);
    assert.equal(empty.error, 'Nothing to compact (session too small)');
    assert.equal(fixture.count, 0);

    async function prompt(index, text, answer, inspect) {
      const afterIndex = rpc.records.length;
      assert.equal((await rpc.send('prompt', text)).disposition, 'started');
      const call = await fixture.waitFor(index);
      inspect?.(call);
      call.reply(answer);
      const settled = await rpc.waitFor((entry) => entry.type === 'agent_settled', afterIndex);
      assert.equal(settled.aborted, false);
    }
    await prompt(1, oldText, 'PIPA_COMPACT_OLD_REPLY');
    await prompt(2, recentText, 'PIPA_COMPACT_RECENT_REPLY');

    const before = (await rpc.send('get_entries')).entries;
    const userCount = before.filter((entry) => entry.type === 'message' && entry.message.role === 'user').length;
    assert.equal(userCount, 2);
    const compacting = rpc.request('compact', { customInstructions: summaryInstruction });
    void compacting.catch(() => {});
    const first = await Promise.race([
      fixture.waitFor(3).then((call) => ({ call })),
      compacting.then((reply) => ({ reply })),
    ]);
    assert.ok(first.call, `Compact ended before requesting a fixture summary: ${first.reply?.error ?? 'no provider request'}`);
    const summary = first.call;
    assert.ok(summary.context.some(({ text }) => text.includes(oldMarker)));
    assert.ok(summary.context.some(({ text }) => text.includes(summaryInstruction)));
    summary.reply(summaryText);
    const compacted = await compacting.catch((error) => {
      throw new Error(`Compact did not return after ${fixture.count} model requests.`, { cause: error });
    });
    assert.equal(compacted.success, true);
    assert.ok(compacted.data.summary.includes(summaryText));

    const updated = await rpc.send('get_entries');
    const leaf = updated.entries.find((entry) => entry.id === updated.leafId);
    assert.equal(leaf?.type, 'compaction');
    assert.ok(leaf.summary.includes(summaryText));
    assert.equal(updated.entries.filter((entry) => entry.type === 'message' && entry.message.role === 'user').length, userCount);

    await prompt(4, nextText, 'PIPA_COMPACT_NEXT_REPLY', verifyProjectedContext);
    assert.equal(fixture.count, 4);
    console.log('Pi compact skipped empty history, appended a compacted leaf, and reused the summary and recent messages on the next prompt.');
  } finally {
    try { await rpc?.close(); }
    finally {
      await fixture?.close();
      if (dirname(root) === base && basename(root).startsWith('pi-pa-compact-')) {
        await rm(root, { force: true, recursive: true, maxRetries: 3 });
      }
    }
  }
}

if (require.main === module) main().catch((error) => { console.error(error); process.exitCode = 1; });

module.exports = { compaction, oldMarker, oldText, recentText, summaryText, nextText, verifyProjectedContext };
