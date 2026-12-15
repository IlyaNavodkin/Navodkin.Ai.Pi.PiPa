import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync } from 'node:fs';
import { createConnection } from 'node:net';
import { dirname } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { createMcpPipe, type McpPipeLease, type McpInvocation } from '../../packages/core/mcp-pipe';
import { exchangeSubagentTool, SUBAGENT_TOOL_ID, subagentExtensionEnv } from '../../packages/pi-adapter/src/subagent-channel';
import { exchangeMcpTool, MAX_MCP_PIPE_REQUEST_BYTES, type McpBrokerOutcome, type McpBrokerReply,
  type McpToolDefinition } from '../../packages/pi-adapter/src/mcp-channel';

const windowsOnly = { skip: process.platform !== 'win32', timeout: 10_000 };
const returned: McpBrokerOutcome = { kind: 'returned', isError: false, text: 'fixture', truncated: false };

function tool(): McpToolDefinition {
  return { id: randomUUID(), description: 'Read approved local fixture data.', inputSchema: { type: 'object' } };
}

function wire(lease: McpPipeLease, extra: Record<string, unknown> = {}) {
  return JSON.stringify({ token: lease.connection.token, toolId: lease.connection.tools[0].id,
    toolCallId: 'fixture-call', args: { query: 'Запрос' }, ...extra }) + '\n';
}

function send(lease: McpPipeLease, data: string | Buffer): Promise<McpBrokerReply> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path: lease.connection.endpoint });
    socket.setTimeout(3000, () => socket.destroy(new Error('Fixture client timed out.')));
    socket.setEncoding('utf8');
    let response = '';
    socket.once('connect', () => socket.write(data));
    socket.once('error', reject);
    socket.once('close', () => reject(new Error('Pipe closed without a response.')));
    socket.on('data', (part: string) => {
      response += part;
      const end = response.indexOf('\n');
      if (end === -1) return;
      try { resolve(JSON.parse(response.slice(0, end)) as McpBrokerReply); }
      catch (error) { reject(error); }
      finally { socket.destroy(); }
    });
  });
}

test('macOS exposes only delegation through a private socket and removes it on close', { skip: process.platform !== 'darwin' }, async t => {
  const pipe = createMcpPipe();
  t.after(() => pipe.close());
  const scope = { tools: [{ ...tool(), id: SUBAGENT_TOOL_ID }], async invoke() { return returned; } };
  await assert.rejects(pipe.authorize(scope));
  await assert.rejects(pipe.authorize({ ...scope, delegation: true, tools: [tool()] }));
  const lease = await pipe.authorize({ ...scope, delegation: true });
  const { endpoint } = lease.connection;
  const directory = dirname(endpoint);
  assert.equal(lstatSync(directory).mode & 0o777, 0o700);
  assert.ok(lstatSync(endpoint).isSocket());
  assert.equal(lstatSync(endpoint).mode & 0o777, 0o600);
  assert.equal((await send(lease, wire(lease, { token: 'A'.repeat(43) }))).ok, false);
  const call = () => exchangeSubagentTool(lease.connection, 'call', { task: 'test' });
  assert.deepEqual(await call(), returned);
  chmodSync(endpoint, 0o640);
  assert.throws(() => subagentExtensionEnv(lease.connection));
  assert.equal((await call()).kind, 'rejected');
  chmodSync(endpoint, 0o600);
  chmodSync(directory, 0o750);
  assert.equal((await call()).kind, 'rejected');
  chmodSync(directory, 0o700);
  assert.deepEqual(await call(), returned);
  lease.release();
  await lease.settled;
  assert.equal((await call()).kind, 'rejected');
  await pipe.close();
  assert.equal(existsSync(directory), false);
});

test('macOS reports a lost subagent reply as unknown without retrying', { skip: process.platform !== 'darwin' }, async t => {
  const pipe = createMcpPipe();
  t.after(() => pipe.close());
  let calls = 0;
  const lease = await pipe.authorize({
    delegation: true, tools: [{ ...tool(), id: SUBAGENT_TOOL_ID }],
    async invoke() { calls++; throw new Error('lost reply'); },
  });
  const result = await exchangeSubagentTool(lease.connection, 'lost', { task: 'test' });
  assert.equal(result.kind, 'unknown');
  assert.equal(calls, 1);
});

test('one Windows pipe authenticates and isolates independent lease scopes', windowsOnly, async () => {
  const firstTool = tool();
  const secondTool = tool();
  const calls: Array<{ scope: string; request: McpInvocation }> = [];
  const pipe = createMcpPipe();
  try {
    const [first, second] = await Promise.all([
      pipe.authorize({ tools: [firstTool], async invoke(request) { calls.push({ scope: 'first', request }); return returned; } }),
      pipe.authorize({ tools: [secondTool], async invoke(request) { calls.push({ scope: 'second', request }); return returned; } }),
    ]);
    assert.equal(first.connection.endpoint, second.connection.endpoint);
    assert.notEqual(first.connection.token, second.connection.token);
    assert.equal(Buffer.from(first.connection.token, 'base64url').byteLength, 32);
    assert.equal((await send(first, wire(first, { toolId: secondTool.id }))).ok, false);
    assert.equal((await send(first, wire(first, { token: second.connection.token }))).ok, false);
    assert.equal((await send(first, wire(first, { token: 'A'.repeat(43) }))).ok, false);

    assert.deepEqual(await send(first, wire(first)), { ok: true, result: returned });
    assert.deepEqual(await exchangeMcpTool(second.connection, secondTool.id, 'other-call', { query: 'Второй' }), returned);
    assert.deepEqual(calls, [
      { scope: 'first', request: { toolId: firstTool.id, toolCallId: 'fixture-call', args: { query: 'Запрос' } } },
      { scope: 'second', request: { toolId: secondTool.id, toolCallId: 'other-call', args: { query: 'Второй' } } },
    ]);
    first.release();
    await first.settled;
    assert.equal((await send(first, wire(first))).ok, false);
    assert.deepEqual(await send(second, wire(second)), { ok: true, result: returned });
  } finally { await pipe.close(); }
});

test('rejects malformed, oversized, invalid UTF-8 and repeated frames before invocation', windowsOnly, async () => {
  const pipe = createMcpPipe();
  try {
    const lease = await pipe.authorize({ tools: [tool()], async invoke() { assert.fail('Unexpected invocation'); } });
    const good = wire(lease);
    const invalidUtf8 = Buffer.concat([Buffer.from(good.replace('Запрос', '')), Buffer.from([0xff])]);
    const invalidInsideJson = Buffer.concat([Buffer.from(good.slice(0, -4)), Buffer.from([0xff]), Buffer.from(good.slice(-4))]);
    for (const payload of [
      good + good, '{"broken":true}\n', wire(lease, { projectId: 'foreign-scope' }), wire(lease, { args: [] }),
      wire(lease, { toolCallId: 'x'.repeat(257) }), wire(lease, { toolCallId: 'broken id' }),
      wire(lease, { args: { query: 'x'.repeat(MAX_MCP_PIPE_REQUEST_BYTES) } }), invalidUtf8, invalidInsideJson,
    ]) assert.equal((await send(lease, payload)).ok, false);
  } finally { await pipe.close(); }
});

test('same lease is bounded while an invocation is pending; revoke and close wait for its settlement', windowsOnly, async () => {
  const entered = Promise.withResolvers<AbortSignal>();
  const finish = Promise.withResolvers<McpBrokerOutcome>();
  const scope = new AbortController();
  const pipe = createMcpPipe();
  try {
    const definition = tool();
    const lease = await pipe.authorize({ tools: [definition], signal: scope.signal, async invoke(_request, signal) {
      entered.resolve(signal);
      return finish.promise;
    } });
    const first = exchangeMcpTool(lease.connection, definition.id, 'call-once', {});
    const peer = await entered.promise;
    assert.equal((await send(lease, wire(lease, { toolCallId: 'while-busy' }))).ok, false);
    scope.abort();
    assert.equal(peer.aborted, true);
    assert.equal((await first).kind, 'unknown');
    const state = { settled: false, closed: false };
    const settled = lease.settled.then(() => { state.settled = true; });
    const closing = pipe.close();
    assert.equal(pipe.close(), closing);
    void closing.then(() => { state.closed = true; });
    await setImmediate();
    assert.deepEqual(state, { settled: false, closed: false });
    await assert.rejects(pipe.authorize({ tools: [definition], async invoke() { return returned; } }));
    finish.resolve(returned);
    await Promise.all([closing, settled]);
    assert.deepEqual(state, { settled: true, closed: true });
    await assert.rejects(send(lease, wire(lease)));
  } finally {
    finish.resolve(returned);
    await pipe.close();
  }
});

test('peer disconnect aborts the accepted callback and callback exceptions become unknown', windowsOnly, async () => {
  const pipe = createMcpPipe();
  const entered = Promise.withResolvers<AbortSignal>();
  const stopped = Promise.withResolvers<void>();
  const definition = tool();
  let calls = 0;
  try {
    const lease = await pipe.authorize({ tools: [definition], async invoke({ toolCallId }, peer) {
      calls++;
      if (toolCallId === 'throw') throw new Error('test broker internal diagnostic');
      entered.resolve(peer);
      await new Promise<void>(resolve => peer.addEventListener('abort', () => resolve(), { once: true }));
      stopped.resolve();
      return returned;
    } });
    assert.equal((await exchangeMcpTool(lease.connection, definition.id, 'throw', {})).kind, 'unknown');
    const client = new AbortController();
    const pending = exchangeMcpTool(lease.connection, definition.id, 'disconnect', {}, client.signal);
    const peer = await entered.promise;
    client.abort();
    assert.equal((await pending).kind, 'unknown');
    await stopped.promise;
    assert.equal(peer.aborted, true);
    assert.equal(calls, 2);
  } finally { await pipe.close(); }
});

test('bounds concurrent invocations across separate authorized leases', windowsOnly, async () => {
  const pipe = createMcpPipe();
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<McpBrokerOutcome>();
  let count = 0;
  try {
    const leases = await Promise.all(Array.from({ length: 9 }, () => pipe.authorize({ tools: [tool()], async invoke() {
      count++;
      if (count === 8) started.resolve();
      return finish.promise;
    } })));
    const invokes = leases.slice(0, 8).map(lease => send(lease, wire(lease)));
    await started.promise;
    assert.equal((await send(leases[8], wire(leases[8]))).ok, false);
    assert.equal(count, 8);
    finish.resolve(returned);
    assert.deepEqual(await Promise.all(invokes), Array.from({ length: 8 }, () => ({ ok: true, result: returned })));
  } finally {
    finish.resolve(returned);
    await pipe.close();
  }
});
