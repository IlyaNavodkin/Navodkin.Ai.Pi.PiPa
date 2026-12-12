import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { isMcpRequest, normalizeMcpEndpoint } from '../../packages/contracts/mcp';
import { McpCatalog, mcpToolDefinitionHash, migrateMcpCatalog } from '../../packages/core/mcp-catalog';
import { McpInvocationJournal, migrateMcpInvocations } from '../../packages/core/mcp-invocations';

const endpoint = 'http://127.0.0.1:8000/mcp';
const definition = {
  name: 'read_status', description: 'Read an offline project status.',
  inputSchema: { type: 'object', properties: { project: { type: 'string' } } },
  annotations: { readOnlyHint: true, openWorldHint: false },
};

test('validates explicit MCP endpoint and rejects credentials, queries and plaintext remote hosts', () => {
  assert.equal(normalizeMcpEndpoint(endpoint), endpoint);
  assert.equal(normalizeMcpEndpoint('https://EXAMPLE.ORG/mcp'), 'https://example.org/mcp');
  assert.equal(normalizeMcpEndpoint('http://[::1]:8000/mcp'), 'http://[::1]:8000/mcp');
  for (const value of ['file:///tmp/mcp', 'http://192.168.1.1/mcp', 'http://127.0.0.1.example.org',
    'https://user:pass@example.org/mcp', 'https://example.org/mcp?token=secret', 'https://example.org/mcp#fragment',
    'http://0x7f000001/mcp', ' https://example.org/mcp', 'https:\\example.org\\mcp']) {
    assert.equal(normalizeMcpEndpoint(value), undefined, value);
    assert.equal(isMcpRequest({ type: 'mcp.discover', endpoint: value }), false, value);
  }
  assert.ok(isMcpRequest({ type: 'mcp.trust', discoveryId: randomUUID(), toolName: 'read_status' }));
  assert.equal(isMcpRequest({ type: 'mcp.trust', discoveryId: randomUUID(), toolName: '../../read' }), false);
});

test('pins read-only metadata, rejects changed capabilities and does not rely on hints for approval', () => {
  const hash = mcpToolDefinitionHash(definition);
  assert.equal(hash, '88c32e729034e63073ed1acdd0d9d5d3769f49b17eab1577187c47d378a843ed');
  assert.equal(mcpToolDefinitionHash({ ...definition, inputSchema: { properties: definition.inputSchema.properties, type: 'object' } }), hash);
  assert.notEqual(mcpToolDefinitionHash({ ...definition, description: 'Changed response.' }), hash);
  assert.equal(mcpToolDefinitionHash({ ...definition, annotations: { readOnlyHint: true } }), undefined);
  assert.equal(mcpToolDefinitionHash({ ...definition, annotations: { readOnlyHint: true, openWorldHint: false, destructiveHint: true } }), undefined);
  assert.equal(mcpToolDefinitionHash({ ...definition, inputSchema: { type: 'object', properties: { huge: 'x'.repeat(12_000) } } }), undefined);
});

test('requires a separate write grant and signs the effect and destructive flag', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  migrateMcpCatalog(db);
  const key = randomBytes(32);
  const catalog = new McpCatalog(db, () => key);
  const id = randomUUID();
  const write = { ...definition, annotations: { readOnlyHint: false, openWorldHint: false, destructiveHint: true } };
  const noDestructive = { ...write, annotations: { ...write.annotations, destructiveHint: false } };
  const defaultDestructive = { ...write, annotations: { readOnlyHint: false, openWorldHint: false } };
  assert.notEqual(mcpToolDefinitionHash(write), mcpToolDefinitionHash(noDestructive));
  assert.throws(() => catalog.trust(id, endpoint, write));
  assert.throws(() => catalog.trust(id, endpoint, definition, 'write'));
  assert.deepEqual(catalog.trust(id, endpoint, write, 'write'), {
    id, endpoint, name: write.name, description: write.description, status: 'enabled', effect: 'write', destructive: true,
  });
  assert.equal(catalog.getActive(id)?.effect, 'write');
  assert.equal(catalog.trust(randomUUID(), endpoint, defaultDestructive, 'write').destructive, true);
  assert.equal(catalog.trust(randomUUID(), endpoint, noDestructive, 'write').destructive, undefined);
  assert.throws(() => catalog.trust(id, endpoint, noDestructive, 'write'));
  assert.throws(() => catalog.trust(id, endpoint, write, 'read'));
  db.prepare("UPDATE mcp_grants SET descriptor = json_set(descriptor, '$.annotations.destructiveHint', json('false')) WHERE id = ?").run(id);
  assert.equal(catalog.getActive(id), undefined);
});

test('trust is profile-bound, revocable and idempotent while different discoveries keep separate IDs', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  migrateMcpCatalog(db);
  const ownerKey = randomBytes(32);
  const owner = new McpCatalog(db, () => ownerKey);
  const restored = new McpCatalog(db, () => randomBytes(32));
  const id = randomUUID();
  const nextId = randomUUID();
  assert.equal(owner.getActive(id), undefined);
  assert.equal(owner.trust(id, endpoint, definition).status, 'enabled');
  assert.deepEqual(owner.trust(id, endpoint, definition), owner.list()[0]);
  assert.throws(() => owner.trust(id, `${endpoint}/another`, definition));
  assert.equal(owner.getActive(id)?.descriptor.name, 'read_status');
  assert.equal(restored.list()[0].status, 'unverified');
  assert.equal(restored.getActive(id), undefined);
  assert.equal(owner.disable(id).status, 'disabled');
  assert.equal(owner.trust(id, endpoint, definition).status, 'disabled');
  assert.equal(owner.getActive(id), undefined);
  assert.notEqual(owner.trust(nextId, endpoint, definition).id, id);
  db.prepare("UPDATE mcp_grants SET endpoint = 'https://another.example/mcp' WHERE id = ?").run(nextId);
  assert.equal(owner.getActive(nextId), undefined);
});

test('reserves one dispatch per call and fences unknown outcomes by conversation and tool across recovery', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`PRAGMA foreign_keys = ON;
    CREATE TABLE conversations (id TEXT PRIMARY KEY);
    INSERT INTO conversations VALUES ('chat-a'), ('chat-b');
    CREATE TABLE turns (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id));
    INSERT INTO turns VALUES ('a1', 'chat-a'), ('a2', 'chat-a'), ('b1', 'chat-b');`);
  migrateMcpCatalog(db);
  migrateMcpInvocations(db);
  const key = randomBytes(32);
  const catalog = new McpCatalog(db, () => key);
  const journal = new McpInvocationJournal(db);
  const toolA = catalog.trust(randomUUID(), endpoint, definition).id;
  const toolB = catalog.trust(randomUUID(), endpoint, definition).id;
  const call = { conversationId: 'chat-a', turnId: 'a1', toolId: toolA, toolCallId: 'provider-call-1' };

  const intent = journal.reserve(call);
  assert.ok(intent);
  assert.equal(journal.reserve(call), undefined);
  assert.equal(journal.reserve({ ...call, turnId: 'b1' }), undefined);
  assert.equal(journal.dispatch(intent), true);
  assert.equal(journal.dispatch(intent), false);
  assert.ok(journal.reserve({ ...call, toolId: toolB, toolCallId: 'provider-call-2' }));
  assert.equal(journal.reserve({ ...call, toolCallId: 'provider-call-3' }), undefined);
  assert.ok(journal.reserve({ ...call, conversationId: 'chat-b', turnId: 'b1' }));

  new McpInvocationJournal(db).recover();
  const outcome = db.prepare('SELECT status FROM mcp_invocations WHERE id = ?').get(intent)?.status;
  assert.equal(outcome, 'unknown');
  assert.equal(journal.finish(intent, 'returned'), undefined);
  assert.equal(journal.reserve({ ...call, turnId: 'a2' }), undefined);
  const other = journal.reserve({ ...call, turnId: 'a2', toolId: toolB });
  assert.ok(other);
  assert.equal(journal.dispatch(other), true);
  assert.equal(journal.finish(other, 'returned'), 'returned');
  assert.ok(journal.reserve({ ...call, turnId: 'a2', toolId: toolB, toolCallId: 'provider-call-2' }));
});
