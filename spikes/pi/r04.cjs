const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');

const provider = 'pipa-r04-fixture';
const model = 'r04-fixture';
const reasoningModel = 'r04-fixture-reasoning';
const messages = {
  initial: 'PIPA_R04_INITIAL', steer: 'PIPA_R04_STEER', followUp: 'PIPA_R04_FOLLOW_UP', queued: 'PIPA_R04_QUEUED',
  firstReply: 'PIPA_R04_FIRST_REPLY', steerReply: 'PIPA_R04_STEER_REPLY',
  followUpReply: 'PIPA_R04_FOLLOW_UP_REPLY', queueReply: 'PIPA_R04_QUEUE_REPLY',
};

function isolatedEnvironment(agentDir) {
  const systemKeys = new Set([
    'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
    'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'OS', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS',
  ]);
  const system = Object.fromEntries(Object.entries(process.env).filter(([key]) => systemKeys.has(key.toUpperCase())));
  return { ...system, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', NO_PROXY: '127.0.0.1,localhost' };
}

async function createPiFixture(root, { compaction, images = false, collectImages = images, toolDefinitions = false } = {}) {
  const agentDir = join(root, 'pi-agent');
  const environment = isolatedEnvironment(agentDir);
  const calls = [];
  const activity = new EventEmitter();
  const server = createServer((request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404).end();
      return;
    }
    let text = '';
    request.setEncoding('utf8').on('data', (part) => {
      text += part;
      if (text.length > 1024 * 1024) request.destroy();
    });
    request.on('end', () => {
      let payload;
      try { payload = JSON.parse(text); }
      catch { response.writeHead(400).end(); return; }
      if ((payload?.model !== model && payload?.model !== reasoningModel) || payload.stream !== true || !Array.isArray(payload.messages)) {
        response.writeHead(400).end();
        return;
      }

      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' });
      const base = { id: `chatcmpl-r04-${calls.length + 1}`, object: 'chat.completion.chunk', created: 1, model: payload.model };
      const part = (delta, finish_reason, usage) => {
        response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }], ...(usage ? { usage } : {}) })}\n\n`);
      };
      const finish = (reason, { input = 4, output = 2 } = {}) => {
        part({}, reason, { prompt_tokens: input, completion_tokens: output, total_tokens: input + output });
        response.end('data: [DONE]\n\n');
      };
      const ensureOpen = () => {
        assert.equal(response.writableEnded || response.destroyed, false, 'Fixture response already closed.');
      };
      part({ role: 'assistant' }, null);
      const context = payload.messages.map((entry) => ({ role: entry?.role, text: messageText(entry?.content) }));
      calls.push({
        model: payload.model,
        reasoningEffort: payload.reasoning_effort,
        context,
        users: context.filter((entry) => entry.role === 'user').map((entry) => entry.text),
        ...(toolDefinitions && { tools: Array.isArray(payload.tools) ? payload.tools.map(tool => tool.function) : [] }),
        ...(collectImages && { imageUrls: payload.messages.flatMap(entry => Array.isArray(entry?.content)
          ? entry.content.filter(part => part?.type === 'image_url' && typeof part.image_url?.url === 'string').map(part => part.image_url.url)
          : []) }),
        thinking(text) {
          ensureOpen();
          part({ reasoning_content: text }, null);
        },
        delta(replyText) {
          ensureOpen();
          part({ content: replyText }, null);
        },
        reply(replyText, usage) {
          ensureOpen();
          part({ content: replyText }, null);
          finish('stop', usage);
        },
        failKnown() {
          ensureOpen();
          finish('content_filter');
        },
        toolCalls(calls) {
          ensureOpen();
          part({ tool_calls: calls.map(({id,name,args},index)=>({index,id,type:'function',function:{name,arguments:JSON.stringify(args)}})) },null);
          finish('tool_calls');
        },
        toolCall(id, name, args, usage) {
          ensureOpen();
          part({ tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, null);
          finish('tool_calls', usage);
        },
      });
      activity.emit('request');
    });
  });
  async function close() {
    if (!server.listening) return;
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
  try {
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
    await mkdir(agentDir);
    const input = images ? ['text', 'image'] : ['text'];
    await writeFile(join(agentDir, 'models.json'), JSON.stringify({
      providers: { [provider]: {
        baseUrl, api: 'openai-completions', apiKey: 'fixture-only-not-a-credential',
        models: [
          { id: model, name: 'R04 test model', reasoning: false, input, contextWindow: 8192, maxTokens: 256 },
          {
            id: reasoningModel, name: 'R04 reasoning test model', reasoning: true, input,
            contextWindow: 8192, maxTokens: 256, compat: { supportsReasoningEffort: true },
          },
        ],
      } },
    }), 'utf8');
    await writeFile(join(agentDir, 'settings.json'), JSON.stringify({
      defaultProvider: provider, defaultModel: model, ...(compaction ? { compaction } : {}),
    }), 'utf8');
    return {
      environment,
      get count() { return calls.length; },
      async waitFor(index, timeoutMs = 20_000) {
        const signal = AbortSignal.timeout(timeoutMs);
        try {
          while (calls.length < index) await once(activity, 'request', { signal });
          return calls[index - 1];
        } catch {
          assert.fail(`Local Pi model request ${index} did not arrive. Requests observed: ${calls.length}.`);
        }
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

function messageText(content) {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.map((part) => part?.type === 'text' ? part.text : '').join('') : '';
}

function startRpc(cwd, environment) {
  const executable = join(__dirname, '../../node_modules/@earendil-works/pi-coding-agent/dist/bundle/rpc-entry.js');
  const args = [executable, '--offline', '--no-session', '--no-tools', '--no-extensions', '--no-mcp', '--no-context-files', '--no-approve'];
  const child = spawn(process.execPath, args, { cwd, env: environment, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const exited = once(child, 'close');
  void exited.catch(() => {});
  const activity = new EventEmitter();
  const records = [];
  let buffer = '';
  let invalidRecord = false;
  child.stderr.resume();
  child.stdin.on('error', () => activity.emit('record'));
  child.on('close', () => activity.emit('record'));
  child.stdout.setEncoding('utf8').on('data', (part) => {
    buffer += part;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      try { records.push(JSON.parse(buffer.slice(0, end))); }
      catch { invalidRecord = true; }
      buffer = buffer.slice(end + 1);
      activity.emit('record');
    }
  });
  async function waitFor(test, afterIndex = 0) {
    const signal = AbortSignal.timeout(20_000);
    for (;;) {
      const found = records.slice(afterIndex).find(test);
      if (found) return found;
      assert.equal(invalidRecord || child.exitCode !== null, false, 'Pi ended RPC without the expected record.');
      await once(activity, 'record', { signal });
    }
  }
  let sequence = 0;
  async function request(type, fields = {}) {
    const id = `fixture-${++sequence}`;
    child.stdin.write(JSON.stringify({ id, type, ...fields }) + '\n');
    return waitFor((entry) => entry.type === 'response' && entry.id === id);
  }
  return {
    records,
    waitFor,
    request,
    async send(type, message) {
      const reply = await request(type, message === undefined ? {} : { message });
      assert.equal(reply.success, true, `Pi rejected ${type}.`);
      return reply.data;
    },
    async close() {
      child.stdin.end();
      const timer = setTimeout(() => child.kill(), 5000);
      try { await exited; }
      finally { clearTimeout(timer); }
    },
  };
}

async function main() {
  const base = resolve(tmpdir());
  const root = await mkdtemp(join(base, 'pi-pa-r04-rpc-'));
  let fixture;
  let rpc;
  try {
    fixture = await createPiFixture(root);
    rpc = startRpc(root, fixture.environment);
    const state = await rpc.send('get_state');
    assert.equal(state.model?.provider, provider);
    assert.equal(state.model?.id, model);
    assert.equal((await rpc.send('prompt', messages.initial)).disposition, 'started');

    const first = await fixture.waitFor(1);
    assert.deepEqual(first.users, [messages.initial]);
    assert.equal((await rpc.send('steer', messages.steer)).disposition, 'queued');
    first.reply(messages.firstReply);
    const second = await fixture.waitFor(2);
    assert.deepEqual(second.users, [messages.initial, messages.steer]);
    assert.equal((await rpc.send('follow_up', messages.followUp)).disposition, 'queued');
    second.reply(messages.steerReply);
    const third = await fixture.waitFor(3);
    assert.deepEqual(third.users, [messages.initial, messages.steer, messages.followUp]);
    third.reply(messages.followUpReply);

    const settled = await rpc.waitFor((entry) => entry.type === 'agent_settled');
    assert.equal(settled.aborted, false);
    const delivered = rpc.records.filter((entry) => entry.type === 'message_end' && entry.message?.role === 'user')
      .map((entry) => messageText(entry.message.content));
    assert.deepEqual(delivered, [messages.initial, messages.steer, messages.followUp]);
    assert.equal(fixture.count, 3);
    console.log('Pi RPC accepted both supplementary messages, delivered them in order and settled one turn.');
  } finally {
    try { await rpc?.close(); }
    finally {
      await fixture?.close();
      if (dirname(root) === base && basename(root).startsWith('pi-pa-r04-rpc-')) {
        await rm(root, { force: true, recursive: true, maxRetries: 3 });
      }
    }
  }
}

if (require.main === module) main().catch((error) => { console.error(error); process.exitCode = 1; });

module.exports = { createPiFixture, fixtureModels: { provider, model, reasoningModel }, messages, startRpc };
