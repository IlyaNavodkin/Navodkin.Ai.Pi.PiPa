import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { exchangeMcpTool, mcpEnvironment, mcpExtensionEnv, mcpToolAlias, readMcpExtensionEnv,
  type McpBrokerReply, type McpConnectionOptions } from "../../packages/pi-adapter/src/mcp-channel.js";

const windowsOnly = { skip: process.platform !== "win32" };

function connectionForFixture(): McpConnectionOptions {
  return {
    endpoint: `\\\\.\\pipe\\pipa-mcp-${randomUUID()}`, token: randomBytes(32).toString("base64url"),
    tools: [{ id: randomUUID(), description: "Read one local fixture record.", inputSchema: {
      type: "object", properties: { key: { type: "string", maxLength: 40 } }, required: ["key"], additionalProperties: false,
    } }],
  };
}

async function listen(t: TestContext, respond: (socket: Socket, connection: McpConnectionOptions) => void) {
  const connection = connectionForFixture();
  const received: unknown[] = [];
  const server = createServer(socket => {
    let text = "";
    socket.setEncoding("utf8");
    socket.on("data", (part: string) => {
      text += part;
      const end = text.indexOf("\n");
      if (end === -1) return;
      received.push(JSON.parse(text.slice(0, end)));
      respond(socket, connection);
    });
  });
  await new Promise<void>((ready, reject) => server.once("error", reject).listen(connection.endpoint, ready));
  t.after(() => new Promise<void>(done => server.close(() => done())));
  return { connection, received };
}

function reply(socket: Socket, value: McpBrokerReply): void {
  socket.end(JSON.stringify(value) + "\n");
}

async function pinnedPiSession(t: TestContext, connection: McpConnectionOptions) {
  const base = await realpath(tmpdir());
  const directory = await mkdtemp(join(base, "pi-pa-mcp-extension-"));
  t.after(async () => {
    const target = await realpath(directory);
    assert.equal(dirname(target), base);
    assert.ok(basename(target).startsWith("pi-pa-mcp-extension-"));
    await rm(target, { force: true, recursive: true });
  });
  for (const [key, value] of Object.entries({ PI_OFFLINE: "1", ...mcpExtensionEnv(connection) })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const { createAgentSession, DefaultResourceLoader, SettingsManager, SessionManager } = await import("@earendil-works/pi-coding-agent");
  const loader = new DefaultResourceLoader({
    cwd: directory, agentDir: directory, settingsManager: SettingsManager.create(directory, directory, { projectTrusted: false }),
    noExtensions: true, disabledBuiltinExtensions: ["mcp"], noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    additionalExtensionPaths: [resolve(__dirname, "../../packages/pi-adapter/src/mcp-extension.js")],
    systemPrompt: "", appendSystemPrompt: [""],
  });
  await loader.reload();
  const { session } = await createAgentSession({ cwd: directory, agentDir: directory, resourceLoader: loader,
    sessionManager: SessionManager.inMemory(directory), tools: connection.tools.map(tool => mcpToolAlias(tool.id)) });
  return session;
}

test("the MCP launch manifest accepts only a bounded private lease with unique object tools", () => {
  const connection = connectionForFixture();
  const env = mcpExtensionEnv(connection);
  assert.deepEqual(readMcpExtensionEnv(env), connection);
  assert.doesNotMatch(env[mcpEnvironment.tools], new RegExp(connection.token));
  assert.throws(() => mcpExtensionEnv({ ...connection, endpoint: "https://example.test/mcp" }), /Некорректная конфигурация/);
  assert.throws(() => mcpExtensionEnv({ ...connection, tools: [...connection.tools, ...connection.tools] }), /Некорректная конфигурация/);
  assert.equal(readMcpExtensionEnv({ ...env, [mcpEnvironment.tools]: "{" }), undefined);
});

test("pinned Pi registers the chosen MCP alias and its actual argument schema, then uses the private named pipe", windowsOnly, async t => {
  const { connection, received } = await listen(t, (socket, scope) => reply(socket,
    { ok: true, result: { kind: "returned", isError: false, text: `Local result ${scope.token}`, truncated: true } }));
  const [tool] = connection.tools;
  const alias = mcpToolAlias(tool.id);
  assert.match(alias, /^mcp_[a-f0-9]{32}$/);
  const session = await pinnedPiSession(t, connection);
  try {
    assert.deepEqual(session.getActiveToolNames(), [alias]);
    const descriptor = session.state.tools.find(item => item.name === alias);
    assert.ok(descriptor);
    const { Value } = await import("typebox/value");
    assert.equal(Value.Check(descriptor.parameters, { key: "local" }), true);
    assert.equal(Value.Check(descriptor.parameters, { key: 12 }), false);
    assert.equal(Value.Check(descriptor.parameters, { key: "local", extra: true }), false);
    const result = await descriptor.execute("fixture-call", { key: "local" });
    assert.deepEqual(result.details, { outcome: "returned" });
    assert.deepEqual(result.content, [{ type: "text", text: "Local result [скрыто]\n[Вывод MCP сокращён.]" }]);
    assert.equal(result.isError, false);
    assert.deepEqual(received, [{ token: connection.token, toolId: tool.id, toolCallId: "fixture-call", args: { key: "local" } }]);
  } finally { session.dispose(); }
});

test("unapproved, cancelled, and oversized tool calls never write to the MCP pipe", windowsOnly, async t => {
  const { connection, received } = await listen(t, socket => socket.destroy());
  const [tool] = connection.tools;
  assert.deepEqual(await exchangeMcpTool(connection, randomUUID(), "fixture-unknown", {}), { kind: "rejected", reason: "invalid_request" });
  assert.deepEqual(await exchangeMcpTool(connection, tool.id, "fixture-abort", {}, AbortSignal.abort()), { kind: "rejected", reason: "cancelled" });
  assert.deepEqual(await exchangeMcpTool(connection, tool.id, "fixture-large", { key: "x".repeat(32 * 1024) }),
    { kind: "rejected", reason: "invalid_request" });
  assert.deepEqual(received, []);
});

test("pipe loss after writing is unknown with exactly one request", windowsOnly, async t => {
  const { connection, received } = await listen(t, socket => socket.destroy());
  const [tool] = connection.tools;
  assert.deepEqual(await exchangeMcpTool(connection, tool.id, "lost", { key: "fixture" }), { kind: "unknown", reason: "response" });
  assert.equal(received.length, 1);
});

test("a broker denial keeps internal diagnostics private", windowsOnly, async t => {
  const { connection, received } = await listen(t, socket => reply(socket, { ok: false, error: "private broker text" }));
  const [tool] = connection.tools;
  assert.deepEqual(await exchangeMcpTool(connection, tool.id, "denied", { key: "fixture" }), { kind: "rejected", reason: "denied" });
  assert.equal(received.length, 1);
});
