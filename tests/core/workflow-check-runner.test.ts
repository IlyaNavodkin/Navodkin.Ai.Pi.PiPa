import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { appendFile, copyFile, mkdir, mkdtemp, open, readFile, realpath, rm, rmdir, symlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { workflowCheckExecutable, workflowCheckRunner } from '../../packages/core/workflow-check-runner';

const hasNative = process.platform === 'win32' && existsSync(workflowCheckExecutable);
const fixtureSource = join(__dirname, 'fixtures', 'workflow-check-fixture.exe');

test('workflow check transport reports a certified preflight when the native asset is unavailable', { skip: hasNative }, async () => {
  const result = await workflowCheckRunner.run({
    executable: 'C:\\fixture\\check.exe', cwd: 'C:\\fixture', args: [], timeoutMs: 1000, sha256: '0'.repeat(64),
  });
  assert.deepEqual(result, { kind: 'blocked', reason: 'unavailable' });
});

test('workflow check transport uses the locked executable, scoped cwd and bounded Job Object results', {
  skip: !hasNative || !existsSync(fixtureSource), timeout: 35_000,
}, async t => {
  const base = await realpath(resolve(__dirname, '../..'));
  const fixture = await mkdtemp(join(base, 'workflow-check-transport-'));
  const cwd = join(fixture, 'project with spaces');
  const executable = join(fixture, 'controlled fixture.exe');
  const prepare = (args: string[], timeoutMs = 6000, root = cwd) =>
    workflowCheckRunner.prepare(root, { executable, args, timeoutMs });

  try {
    await mkdir(cwd);
    await copyFile(fixtureSource, executable);

    await t.test('preserves argv and stdout/stderr, and runs in the approved project directory', async () => {
      const argumentsToEcho = ['', 'two words', 'проверка 🧪', 'escaped " quote', 'slash \\', '& | % ! ^ < >'];
      const identity = await prepare(['echo-cwd', ...argumentsToEcho]);
      assert.equal(identity.executable, await realpath(executable));
      assert.equal(identity.cwd, await realpath(cwd));
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(executable)) hash.update(chunk);
      assert.equal(identity.sha256, hash.digest('hex'));
      assert.deepEqual(await workflowCheckRunner.run(identity), {
        kind: 'exited', exitCode: 23, stdout: argumentsToEcho.join('\n') + '\n', stderr: 'fixture stderr\n',
        stdoutTruncated: false, stderrTruncated: false,
      });
      assert.match(await readFile(join(cwd, 'cwd.pid'), 'utf8'), /^\d+\n$/);
    });

    await t.test('preserves the UTF-8 output limit and excludes environment secrets', async () => {
      const secret = 'PIPA_WORKFLOW_TRANSPORT_FIXTURE_SECRET';
      const prior = process.env[secret];
      process.env[secret] = 'fixture-dont-copy';
      try {
        const identity = await prepare(['flood-invalid']);
        const result = await workflowCheckRunner.run(identity);
        assert.equal(result.kind, 'exited');
        assert.equal(result.exitCode, 0);
        assert.equal(result.stderr, 'E'.repeat(64 * 1024));
        assert.equal(result.stderrTruncated, true);
        assert.equal(result.stdoutTruncated, true);
        assert.ok(result.stdout && Buffer.byteLength(result.stdout) <= 64 * 1024);
      } finally {
        if (prior === undefined) delete process.env[secret];
        else process.env[secret] = prior;
      }
    });

    await t.test('rejects a writable image handle before launching the executable', async () => {
      const identity = await prepare(['write']);
      const writeLease = await open(executable, 'r+');
      try {
        assert.deepEqual(await workflowCheckRunner.run(identity), { kind: 'blocked', reason: 'identity_changed' });
        assert.equal(existsSync(join(cwd, 'run.pid')), false);
      } finally { await writeLease.close(); }
    });

    await t.test('rejects a replaced working directory that now points through a junction', async () => {
      const subproject = join(fixture, 'subproject');
      const redirected = join(fixture, 'redirected');
      await Promise.all([mkdir(subproject), mkdir(redirected)]);
      const identity = await prepare(['write'], 6000, subproject);
      await rmdir(subproject);
      await symlink(redirected, subproject, 'junction');
      assert.deepEqual(await workflowCheckRunner.run(identity), { kind: 'blocked', reason: 'identity_changed' });
      assert.equal(existsSync(join(redirected, 'run.pid')), false);
    });

    await t.test('reports timeout after an observed write as unknown', async () => {
      const identity = await prepare(['wait'], 1200);
      assert.deepEqual(await workflowCheckRunner.run(identity), {
        kind: 'unknown', reason: 'timeout', stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false,
      });
      const marker = join(cwd, 'wait.pid');
      assert.match(await readFile(marker, 'utf8'), /^\d+\n$/);
      await rm(marker);
    });

    await t.test('distinguishes cancellation before launch from cancellation after a write', async () => {
      const identity = await prepare(['wait']);
      const marker = join(cwd, 'wait.pid');
      assert.deepEqual(await workflowCheckRunner.run(identity, AbortSignal.abort()), {
        kind: 'blocked', reason: 'cancelled_before_start',
      });
      assert.equal(existsSync(marker), false);
      const controller = new AbortController();
      const running = workflowCheckRunner.run(identity, controller.signal);
      try {
        const until = performance.now() + 3000;
        while (!existsSync(marker) && performance.now() < until) await delay(15);
        assert.ok(existsSync(marker), 'The executable must start and write before cancellation.');
      } finally { controller.abort(); }
      assert.deepEqual(await running, {
        kind: 'unknown', reason: 'cancelled', stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false,
      });
    });

    await t.test('rejects executable bytes changed after the approval preview', async () => {
      const identity = await prepare(['write']);
      await appendFile(executable, 'changed fixture after prepare');
      assert.deepEqual(await workflowCheckRunner.run(identity), { kind: 'blocked', reason: 'identity_changed' });
      assert.equal(existsSync(join(cwd, 'run.pid')), false);
    });
  } finally {
    const target = await realpath(fixture);
    if (dirname(target) === base && basename(target).startsWith('workflow-check-transport-')) {
      await rm(target, { recursive: true, force: true, maxRetries: 3 });
    }
  }
});
