'use strict';

// Run with ELECTRON_RUN_AS_NODE=1 and the packaged executable to measure its SDK.
// The optional --configured flag reads the normal Pi catalogue. Never send a prompt.
const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { mock } = require('node:test');
const { createPiFixture } = require('../../spikes/pi/r04.cjs');
const root = process.versions.electron ? join(process.resourcesPath, 'app') : resolve(__dirname, '../..');
const adapter = join(root, 'dist/packages/pi-adapter/src');
const { createPiRuntime } = require(join(adapter, 'runtime.js'));
const { PiWorkerSession } = require(join(adapter, 'worker-session.js'));

async function main() {
  const configured = process.argv.includes('--configured');
  const cwd = await mkdtemp(join(tmpdir(), 'pipa-catalog-time-'));
  let fixture;
  try {
    if (!configured) {
      fixture = await createPiFixture(cwd);
      process.env = { ...fixture.environment };
    }
    const runtime = createPiRuntime();
    const samples = [];
    for (const [target, method] of [[PiWorkerSession, 'openCatalog'], [PiWorkerSession.prototype, 'getAvailableModels'], [PiWorkerSession.prototype, 'close']]) {
      const original = target[method];
      mock.method(target, method, async function (...args) {
        const start = performance.now();
        const result = await original.apply(this, args);
        samples.at(-1)[method] = Math.round(performance.now() - start);
        return result;
      });
    }
    for (let attempt = 0; attempt < 5; attempt++) {
      const sample = {};
      samples.push(sample);
      const start = performance.now();
      const models = await runtime.models({ cwd, signal: AbortSignal.timeout(30000) });
      sample.total = Math.round(performance.now() - start);
      sample.models = models.length;
      assert.ok(['openCatalog', 'getAvailableModels', 'close'].every(name => Number.isFinite(sample[name])));
    }
    mock.restoreAll();
    const options = {
      cwd, agentDir: process.env.PI_CODING_AGENT_DIR || join(require('node:os').homedir(), '.pi', 'agent'),
      workerPath: join(root, 'dist/packages/pi-worker/src/main.js'),
      version: require(join(adapter, 'worker-protocol.js')).WORKER_PROTOCOL_VERSION,
      env: require(join(adapter, 'index.js')).piChildEnvironment(), sessionDir: cwd,
      tools: [], extensionPaths: [], skills: [], instructions: '', ephemeral: true,
    };
    const catalog = await PiWorkerSession.openCatalog(options);
    let actual;
    try { actual = await catalog.getAvailableModels(); } finally { await catalog.close(); }
    const { session } = await PiWorkerSession.open(options);
    try {
      // Compare all metadata, including provider, vision and supported thinking levels.
      assert.deepEqual(actual, await session.getAvailableModels());
    } finally { await session.close(); }
    if (fixture) assert.equal(fixture.count, 0);
    console.log(JSON.stringify({ configured, samples }));
  } finally {
    mock.restoreAll();
    await fixture?.close();
    await rm(cwd, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error('Catalogue measurement failed', error.name);
  process.exitCode = 1;
});
