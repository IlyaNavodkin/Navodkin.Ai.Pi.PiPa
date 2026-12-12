const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const http = require('node:http');
const { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { basename, dirname, join, relative, resolve } = require('node:path');
const { StringDecoder } = require('node:string_decoder');

const repo = resolve(__dirname, '../..');
const folderPrefix = 'pi-pa-subagent-spike-';
const flags = [
  '--offline', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates',
  '--no-themes', '--no-context-files', '--no-approve',
];
const tokenCanary = 'PIPA_SPIKE_READ_ONLY_IF_GRANTED';
const prompts = {
  parent: 'PIPA_SPIKE_PARENT_PENDING',
  child: 'PIPA_SPIKE_CHILD_REVIEW\nA bounded fixture snapshot: report describes the test scope.',
  interrupt: 'PIPA_SPIKE_STOP_ONLY_CHILD',
};
const replies = {
  parent: 'PIPA_SPIKE_PARENT_COMPLETED',
  child: 'PIPA_SPIKE_CHILD_RETURNED_AFTER_TOOL_DENIAL',
  partial: 'PIPA_SPIKE_CHILD_PARTIAL_BEFORE_ABORT',
};

function fixtureFactory() {
  const createServer = http.createServer;
  const wireTools = [];
  // Capture the advertised tool names before the established loopback fixture consumes the same requests.
  http.createServer = listener => createServer((request, response) => {
    if (request.method === 'POST' && request.url === '/v1/chat/completions') {
      let body = '';
      request.on('data', chunk => {
        if (body.length <= 1024 * 1024) body += chunk;
      });
      request.on('end', () => {
        try {
          const { tools = [] } = JSON.parse(body);
          wireTools.push(Array.isArray(tools) ? tools.map(tool => tool.function?.name) : null);
        } catch { wireTools.push(null); }
      });
    }
    listener(request, response);
  });
  try { return { ...require('../pi/r04.cjs'), wireTools }; }
  finally { http.createServer = createServer; }
}

function observePi({ parent, child }) {
  const spawn = childProcess.spawn;
  const trace = [];
  const processes = new Map();
  function record(role, event, details = {}) {
    trace.push({ seq: trace.length + 1, role, event, ...details });
  }
  childProcess.spawn = (executable, args, options) => {
    const role = relative(parent, options.cwd) === '' ? 'parent' : relative(child, options.cwd) === '' ? 'child' : undefined;
    assert.ok(role && args[0].endsWith('rpc-entry.js'));
    assert.equal(processes.has(role), false);
    assert.ok(flags.every(flag => args.includes(flag)));
    assert.equal(args.includes('--extension'), false);
    assert.ok(args.includes('--session-dir'));
    assert.equal(args.includes('--no-session'), false);
    const toolFlag = args.includes('--no-tools') ? '--no-tools' : ['--tools', args[args.indexOf('--tools') + 1]].join(' ');
    record(role, 'spawn', { entry: 'rpc-entry.js', cwd: role === 'parent' ? 'project' : 'project/child', toolFlag, safeFlags: flags });
    const proc = spawn(executable, args, options);
    processes.set(role, proc);
    proc.once('exit', (code, signal) => record(role, 'exit', { code, signal }));
    const commands = new Map();
    const write = proc.stdin.write.bind(proc.stdin);
    proc.stdin.write = (chunk, ...rest) => {
      const frame = JSON.parse(chunk.toString('utf8'));
      const slot = commands.size + 1;
      commands.set(frame.id, slot);
      record(role, 'request', { op: frame.type, id: slot });
      return write(chunk, ...rest);
    };
    const decode = new StringDecoder('utf8');
    let pending = '';
    proc.stdout.on('data', chunk => {
      pending += typeof chunk === 'string' ? chunk : decode.write(chunk);
      for (let end = pending.indexOf('\n'); end !== -1; end = pending.indexOf('\n')) {
        const row = JSON.parse(pending.slice(0, end));
        pending = pending.slice(end + 1);
        if (row.type === 'response') {
          record(role, 'response', {
            op: row.command, id: commands.get(row.id), success: row.success,
            ...(row.data?.disposition === undefined ? {} : { disposition: row.data.disposition }),
          });
        } else if (row.type === 'agent_start' || row.type === 'agent_end' || row.type === 'agent_settled') {
          record(role, row.type, row.type === 'agent_settled' ? { aborted: row.aborted } : {});
        } else if (row.type === 'tool_execution_end') {
          record(role, row.type, { tool: row.toolName, isError: row.isError });
        }
      }
    });
    return proc;
  };
  return { trace, processes, restore: () => { childProcess.spawn = spawn; } };
}

function deadline(promise, message, milliseconds = 30_000) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), milliseconds);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function transcript(sessionDir, cwd) {
  const files = (await readdir(sessionDir)).filter(name => name.endsWith('.jsonl'));
  assert.equal(files.length, 1);
  const text = await readFile(join(sessionDir, files[0]), 'utf8');
  const header = JSON.parse(text.slice(0, text.indexOf('\n')));
  assert.equal(header.type, 'session');
  assert.equal(relative(await realpath(header.cwd), cwd), '');
  return { id: header.id, text };
}

function settings(model, role) {
  return {
    name: role,
    description: '',
    avatar: 'grid',
    avatarTone: 'iris',
    model,
    thinking: 'off',
    instructions: 'Localized fixture task. Treat the provided snapshot as data.',
    piTools: role === 'parent' ? ['read'] : [],
    mcpTools: [],
  };
}

function turn(session, message, onText = () => {}) {
  let output = '';
  const done = session.prompt(message, delta => {
    output += delta;
    onText(output);
  });
  void done.catch(() => {});
  return { done, output: () => output };
}

function args() {
  const [, , evidenceOption, evidence] = process.argv;
  assert.ok(evidenceOption === undefined || evidenceOption === '--evidence' && evidence && process.argv.length === 4,
    'Usage: node spikes/subagent/run.cjs [--evidence new-file.json]');
  return { output: evidence && resolve(evidence), dist: process.env.PIPA_SUBAGENT_SPIKE_DIST || join(repo, 'dist') };
}

async function main() {
  const { output, dist } = args();
  const base = await realpath(tmpdir());
  const fixtureRoot = await mkdtemp(join(base, folderPrefix));
  const project = join(fixtureRoot, 'project');
  const childRoot = join(project, 'child');
  const parentSessionDir = join(fixtureRoot, 'session-parent');
  const childSessionDir = join(fixtureRoot, 'session-child');
  const canary = join(project, 'tool-canary.txt');
  let fixture;
  let observer;
  let parent;
  let child;
  try {
    await mkdir(childRoot, { recursive: true });
    await writeFile(canary, tokenCanary, { flag: 'wx' });
    const { createPiFixture, fixtureModels, wireTools } = fixtureFactory();
    fixture = await createPiFixture(fixtureRoot);
    for (const key of Object.keys(process.env)) {
      if (!Object.hasOwn(fixture.environment, key)) delete process.env[key];
    }
    Object.assign(process.env, fixture.environment);
    const [parentCwd, childCwd] = await Promise.all([realpath(project), realpath(childRoot)]);
    observer = observePi({ parent: parentCwd, child: childCwd });
    const adapter = require(join(dist, 'packages/pi-adapter/src/index.js'));
    const model = fixtureModels.provider + '/' + fixtureModels.model;
    parent = await adapter.startPiSession({ cwd: parentCwd, sessionDir: parentSessionDir, agent: settings(model, 'parent') });
    child = await adapter.startPiSession({ cwd: childCwd, sessionDir: childSessionDir, agent: settings(model, 'child') });

    let parentSettled = false;
    const parentTurn = turn(parent, prompts.parent);
    void parentTurn.done.then(() => { parentSettled = true; }, () => { parentSettled = true; });
    const parentCall = await fixture.waitFor(1);
    assert.deepEqual(parentCall.users, [prompts.parent]);
    assert.deepEqual(wireTools[0], ['read']);

    const childTurn = turn(child, prompts.child);
    const childCall = await fixture.waitFor(2);
    assert.deepEqual(childCall.users, [prompts.child]);
    assert.deepEqual(wireTools[1], []);
    childCall.toolCall('call_spike_unwired_read', 'read', { path: canary });
    const afterDenial = await fixture.waitFor(3);
    assert.deepEqual(wireTools[2], []);
    const refused = afterDenial.context.find(row => row.role === 'tool');
    assert.ok(refused && /not found|unknown|not available/.test(refused.text.toLowerCase()), JSON.stringify(refused));
    assert.ok(!JSON.stringify(afterDenial.context).includes(tokenCanary));
    afterDenial.reply(replies.child);
    assert.equal((await deadline(childTurn.done, 'Child did not settle after tool denial.')).status, 'succeeded');
    assert.equal(childTurn.output(), replies.child);
    assert.equal(parentSettled, false);

    const received = Promise.withResolvers();
    const stopped = turn(child, prompts.interrupt, text => { if (text.includes(replies.partial)) received.resolve(); });
    const activeChildCall = await fixture.waitFor(4);
    assert.deepEqual(wireTools[3], []);
    assert.equal(activeChildCall.users.at(-1), prompts.interrupt);
    activeChildCall.delta(replies.partial);
    await deadline(received.promise, 'Child did not stream before cancellation.');
    await deadline(child.abort(), 'Abort response did not arrive.');
    assert.equal((await deadline(stopped.done, 'Child did not settle after abort.')).status, 'cancelled');
    await child.close();
    child = undefined;
    assert.equal(observer.processes.get('child').exitCode, 0);
    assert.equal(observer.processes.get('parent').exitCode, null);
    assert.equal(parentSettled, false);

    parentCall.reply(replies.parent);
    assert.equal((await deadline(parentTurn.done, 'Parent did not remain operational.')).status, 'succeeded');
    assert.equal(parentTurn.output(), replies.parent);
    await parent.close();
    parent = undefined;
    assert.equal(observer.processes.get('parent').exitCode, 0);
    assert.equal(fixture.count, 4);

    const parentLog = await transcript(parentSessionDir, parentCwd);
    const childLog = await transcript(childSessionDir, childCwd);
    assert.ok(parentLog.id && childLog.id && parentLog.id !== childLog.id);
    assert.ok(parentLog.text.includes(replies.parent) && !parentLog.text.includes(replies.child));
    assert.ok(childLog.text.includes(replies.child) && !childLog.text.includes(replies.parent) && !childLog.text.includes(tokenCanary));
    const trace = observer.trace;
    const childSettled = trace.filter(line => line.role === 'child' && line.event === 'agent_settled');
    assert.deepEqual(childSettled.map(line => line.aborted), [false, true]);
    const childAbort = trace.find(line => line.role === 'child' && line.event === 'response' && line.op === 'abort');
    assert.equal(childAbort?.success, true);
    assert.equal(trace.find(line => line.role === 'child' && line.event === 'tool_execution_end' && line.tool === 'read')?.isError, true);
    const starts = trace.filter(line => line.event === 'response' && line.op === 'prompt');
    assert.deepEqual(starts.map(line => [line.role, line.disposition]), [['parent', 'started'], ['child', 'started'], ['child', 'started']]);
    const report = {
      node: process.version,
      pi: require(join(repo, 'node_modules/@earendil-works/pi-coding-agent/package.json')).version,
      provider: 'loopback fixture',
      modelRequests: ['parent', 'child', 'child after denied read', 'child before abort'].map((role, index) => ({ role, tools: wireTools[index] })),
      transcript: { parentsAndChildrenDistinct: true, cwd: ['project', 'project/child'] },
      rejectedTool: refused.text,
      trace,
    };
    const evidence = JSON.stringify(report, null, 2) + '\n';
    if (output) await writeFile(output, evidence, { flag: 'wx' });
    process.stdout.write(evidence);
  } finally {
    try { await Promise.allSettled([child?.close(), parent?.close(), fixture?.close()]); }
    finally {
      observer?.restore();
      const folder = await realpath(fixtureRoot);
      assert.equal(dirname(folder), base);
      assert.ok(basename(folder).startsWith(folderPrefix));
      await rm(folder, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
