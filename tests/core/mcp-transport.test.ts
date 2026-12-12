import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { openMcpConnection } from '../../packages/core/mcp-transport';

interface Frame {
  id?: number;
  method: string;
  params?: Record<string, unknown>;
}

type FixtureRequest = { path: string; method: string; headers: IncomingMessage['headers'] };
type ToolReply = (frame: Frame, request: IncomingMessage, response: ServerResponse) => void;

function reply(response: ServerResponse, frame: Frame, result: unknown): void {
  response.writeHead(200, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result }));
}

async function fixture(t: TestContext, options: { toolReply?: ToolReply; version?: string; initialStatus?: number } = {}) {
  const requests: FixtureRequest[] = [];
  const server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const frame = JSON.parse(text) as Frame;
    requests.push({ path: request.url ?? '', method: frame.method, headers: request.headers });
    switch (frame.method) {
      case 'initialize':
        if (options.initialStatus) { response.writeHead(options.initialStatus).end(); return; }
        response.setHeader('Set-Cookie', 'MCP_LOCAL_FIXTURE_COOKIE=1');
        response.setHeader('Mcp-Session-Id', 'mcp-local-fixture');
        return reply(response, frame, { protocolVersion: options.version ?? '2025-11-25', capabilities: { tools: {} },
          serverInfo: { name: 'local-fixture', version: '1' } });
      case 'notifications/initialized':
        response.writeHead(202).end();
        return;
      case 'tools/list':
        return reply(response, frame, { tools: [
          { name: 'get_record', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
          { name: 'change_record', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true, destructiveHint: false } },
        ] });
      case 'tools/call':
        if (options.toolReply) return options.toolReply(frame, request, response);
        return reply(response, frame, { isError: false, content: [{ type: 'text', text: 'record' }] });
      default:
        response.writeHead(405).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  return { endpoint, requests, calls: () => requests.filter(item => item.method === 'tools/call') };
}

test('discovery exposes untrusted declarations and the dispatch guard can deny an advertised mutator', async t => {
  const local = await fixture(t);
  const opened = await openMcpConnection(local.endpoint);
  assert.equal(opened.kind, 'ready');
  const { connection } = opened;
  try {
    const found = await connection.listTools();
    assert.equal(found.kind, 'listed');
    assert.deepEqual(found.tools.map(tool => [tool.name, tool.annotations?.readOnlyHint]), [
      ['get_record', true], ['change_record', true],
    ]);
    assert.equal(local.calls().length, 0);
    const forbidden = await connection.callTool({ name: 'change_record', args: {}, beforeDispatch: () => false });
    assert.deepEqual(forbidden, { kind: 'rejected', reason: 'denied' });
    const cancelled = await connection.callTool({ name: 'get_record', args: {}, signal: AbortSignal.abort(),
      beforeDispatch: () => assert.fail('Called dispatch guard on cancelled request') });
    assert.deepEqual(cancelled, { kind: 'rejected', reason: 'cancelled' });
    assert.deepEqual(await connection.callTool({ name: 'get_record', args: { input: 'x'.repeat(30 * 1024) },
      beforeDispatch: () => assert.fail('Called dispatch guard on oversized arguments') }),
    { kind: 'rejected', reason: 'invalid_request' });
    assert.equal(local.calls().length, 0);

    let journaled = false;
    const allowed = await connection.callTool({ name: 'get_record', args: {}, beforeDispatch: () => {
      assert.equal(local.calls().length, 0);
      assert.equal(journaled, false);
      return journaled = true;
    } });
    assert.equal(journaled, true);
    assert.deepEqual(allowed, { kind: 'returned', isError: false, text: 'record', truncated: false });
    assert.equal(local.calls().length, 1);
    const observed = local.calls()[0].headers;
    assert.equal(observed['mcp-protocol-version'], '2025-11-25');
    assert.equal(observed['mcp-session-id'], 'mcp-local-fixture');
    assert.equal(observed.cookie, undefined);
    assert.equal(observed.authorization, undefined);
  } finally { await connection.close(); }
});

test('confirmed tool errors remain confirmed while text output is bounded and metadata stays private', async t => {
  const local = await fixture(t, { toolReply: (frame, _request, response) => reply(response, frame, {
    isError: true, _meta: { private: 'FIXTURE_METADATA' },
    content: [{ type: 'text', text: '☃'.repeat(12_000) + 'FIXTURE_SENTINEL' }],
  }) });
  const opened = await openMcpConnection(local.endpoint);
  assert.equal(opened.kind, 'ready');
  try {
    const result = await opened.connection.callTool({ name: 'get_record', args: {}, beforeDispatch: () => true });
    assert.equal(result.kind, 'returned');
    assert.equal(result.isError, true);
    assert.equal(result.truncated, true);
    assert.ok(Buffer.byteLength(result.text) <= 16 * 1024);
    assert.doesNotMatch(JSON.stringify(result), /FIXTURE_METADATA|FIXTURE_SENTINEL|\ufffd/);
  } finally { await opened.connection.close(); }
});

for (const mode of ['drop', 'expired', 'redirect', 'auth', 'oversize', 'sse-oversize', 'timeout'] as const) {
  test(`dispatch yields an unknown outcome without replay after ${mode}`, async t => {
    const local = await fixture(t, { toolReply: (frame, request, response) => {
      switch (mode) {
        case 'drop': return request.socket.destroy();
        case 'expired': return response.writeHead(404).end();
        case 'redirect': return response.writeHead(307, { Location: '/unexpected-replay' }).end();
        case 'auth': return response.writeHead(401).end();
        case 'oversize': return reply(response, frame, { content: [{ type: 'text', text: 'x'.repeat(96 * 1024) }] });
        case 'sse-oversize': {
          response.writeHead(200, { 'Content-Type': 'text/event-stream' });
          const event = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { data: 'x'.repeat(28 * 1024) } });
          const result = JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: { content: [{ type: 'text', text: 'too late' }] } });
          return response.end(`data: ${event}\n\n`.repeat(3) + `data: ${result}\n\n`);
        }
        case 'timeout': return;
      }
    } });
    const opened = await openMcpConnection(local.endpoint, { timeoutMs: mode === 'timeout' ? 350 : 2_500 });
    assert.equal(opened.kind, 'ready');
    let guardCount = 0;
    const request = { name: 'get_record', args: {}, beforeDispatch: () => ++guardCount === 1 };
    try {
      const result = await opened.connection.callTool(request);
      assert.deepEqual(result, { kind: 'unknown', reason: mode === 'timeout' ? 'timeout' : 'response' });
      assert.deepEqual(await opened.connection.callTool(request), { kind: 'rejected', reason: 'closed' });
      assert.equal(guardCount, 1);
      assert.deepEqual(local.calls().map(call => call.path), ['/mcp']);
    } finally { await opened.connection.close(); }
  });
}

test('opening enforces the requested protocol and rejects external HTTP and credentials before I/O', async t => {
  const local = await fixture(t, { version: '2026-07-28' });
  assert.deepEqual(await openMcpConnection(local.endpoint), { kind: 'rejected', reason: 'protocol' });
  assert.deepEqual(local.requests.map(request => request.method), ['initialize']);
  assert.deepEqual(await openMcpConnection('http://192.0.2.1/mcp'), { kind: 'rejected', reason: 'endpoint' });
  assert.deepEqual(await openMcpConnection(local.endpoint.replace('//', '//user:secret@')), { kind: 'rejected', reason: 'endpoint' });
  assert.deepEqual(await openMcpConnection(local.endpoint, { signal: AbortSignal.abort() }), { kind: 'rejected', reason: 'cancelled' });
  assert.equal(local.calls().length, 0);
});

test('opening failure is classified as a response failure before any tool dispatch', async t => {
  const local = await fixture(t, { initialStatus: 503 });
  assert.deepEqual(await openMcpConnection(local.endpoint), { kind: 'rejected', reason: 'response' });
  assert.deepEqual(local.requests.map(request => request.method), ['initialize']);
});

test('cancellation after the server received the tool request stays unknown', async t => {
  const caller = new AbortController();
  const local = await fixture(t, { toolReply: () => { caller.abort(); } });
  const opened = await openMcpConnection(local.endpoint);
  assert.equal(opened.kind, 'ready');
  try {
    const result = await opened.connection.callTool({ name: 'get_record', args: {}, signal: caller.signal, beforeDispatch: () => true });
    assert.deepEqual(result, { kind: 'unknown', reason: 'cancelled' });
    assert.deepEqual(local.calls().map(call => call.path), ['/mcp']);
  } finally { await opened.connection.close(); }
});
