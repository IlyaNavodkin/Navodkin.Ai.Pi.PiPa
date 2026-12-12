import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { isMcpPipeRequest, type McpBrokerReply } from "../../packages/pi-adapter/src/mcp-channel.js";
import {
  exchangeSubagentTool, isSubagentTaskArgs, MAX_SUBAGENT_TASK_LENGTH, readSubagentExtensionEnv,
  SUBAGENT_TOOL_ID, SUBAGENT_TOOL_NAME, subagentEnvironment, subagentExtensionEnv, type SubagentConnectionOptions,
} from "../../packages/pi-adapter/src/subagent-channel.js";

const windowsOnly = { skip: process.platform !== "win32" };

function fixtureConnection(): SubagentConnectionOptions {
  return { endpoint: "\\\\.\\pipe\\pipa-mcp-" + randomUUID(), token: randomBytes(32).toString("base64url") };
}

async function listen(t: TestContext, respond: (socket: Socket, connection: SubagentConnectionOptions) => void) {
  const connection = fixtureConnection();
  const received: { toolId: string; toolCallId: string; args: Record<string, unknown> }[] = [];
  const server = createServer(socket => {
    let text = "";
    socket.setEncoding("utf8");
    const read = (part: string) => {
      text += part;
      const end = text.indexOf("\n");
      if (end === -1) return;
      socket.off("data", read);
      const frame: unknown = JSON.parse(text.slice(0, end));
      assert.ok(isMcpPipeRequest(frame));
      assert.equal(frame.token === connection.token, true);
      const { toolId, toolCallId, args } = frame;
      received.push({ toolId, toolCallId, args });
      respond(socket, connection);
    };
    socket.on("data", read);
  });
  await new Promise<void>((ready, reject) => server.once("error", reject).listen(connection.endpoint, ready));
  t.after(() => new Promise<void>(done => server.close(() => done())));
  return { connection, received };
}

function reply(socket: Socket, value: McpBrokerReply): void {
  socket.end(JSON.stringify(value) + "\n");
}

async function pinnedPi(t: TestContext, connection: SubagentConnectionOptions) {
  const base = await realpath(tmpdir());
  const directory = await mkdtemp(join(base, "pi-pa-subagent-extension-"));
  t.after(async () => {
    const target = await realpath(directory);
    assert.equal(dirname(target), base);
    assert.ok(basename(target).startsWith("pi-pa-subagent-extension-"));
    await rm(target, { force: true, recursive: true });
  });
  for (const [key, value] of Object.entries({ PI_OFFLINE: "1", ...subagentExtensionEnv(connection) })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const { createAgentSession, DefaultResourceLoader, SettingsManager, SessionManager } = await import("@earendil-works/pi-coding-agent");
  return async (tools?: string[]) => {
    const loader = new DefaultResourceLoader({
      cwd: directory, agentDir: directory, settingsManager: SettingsManager.create(directory, directory, { projectTrusted: false }),
      noExtensions: true, disabledBuiltinExtensions: ["mcp"], noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      additionalExtensionPaths: [resolve(__dirname, "../../packages/pi-adapter/src/subagent-extension.js")],
      systemPrompt: "", appendSystemPrompt: [""],
    });
    await loader.reload();
    const { session } = await createAgentSession({ cwd: directory, agentDir: directory, resourceLoader: loader,
      sessionManager: SessionManager.inMemory(directory), ...(tools ? { tools } : {}) });
    return session;
  };
}

test("the subagent lease uses only its own environment keys and the shared private Windows pipe shape", () => {
  const connection = fixtureConnection();
  const env = subagentExtensionEnv(connection);
  assert.deepEqual(Object.keys(env).sort(), ["PIPA_SUBAGENT_ENDPOINT", "PIPA_SUBAGENT_TOKEN"]);
  const parsed = readSubagentExtensionEnv(env);
  assert.equal(parsed?.endpoint, connection.endpoint);
  assert.equal(parsed?.token === connection.token, true);
  assert.equal(readSubagentExtensionEnv({ PIPA_MCP_ENDPOINT: connection.endpoint, PIPA_MCP_TOKEN: connection.token }), undefined);
  assert.equal(readSubagentExtensionEnv({ ...env, [subagentEnvironment.token]: "invalid" }), undefined);
  assert.throws(() => subagentExtensionEnv({ ...connection, endpoint: "https://example.test/" }), /Некорректная конфигурация/);
});

test("subagent arguments accept only a bounded task and keep its whitespace", () => {
  assert.ok(isSubagentTaskArgs({ task: "  Summarize\tlocal notes.\n" }));
  assert.ok(isSubagentTaskArgs({ task: "x".repeat(MAX_SUBAGENT_TASK_LENGTH) }));
  for (const args of [{ task: "" }, { task: " \t " }, { task: 3 }, { task: "a\0b" }, { task: "x".repeat(MAX_SUBAGENT_TASK_LENGTH + 1) },
    { task: "test", tool: "read" }, { task: "test", endpoint: "https://example.test/" }, ["test"]]) {
    assert.equal(isSubagentTaskArgs(args), false);
  }
});

test("pinned Pi activates subagent only by explicit name and sends one exact private pipe request", windowsOnly, async t => {
  const { connection, received } = await listen(t, (socket, scope) => reply(socket,
    { ok: true, result: { kind: "returned", isError: false, text: "Child result " + scope.token, truncated: true } }));
  const open = await pinnedPi(t, connection);
  const defaultSession = await open();
  try { assert.ok(!defaultSession.getActiveToolNames().includes(SUBAGENT_TOOL_NAME)); }
  finally { defaultSession.dispose(); }

  const session = await open([SUBAGENT_TOOL_NAME]);
  try {
    assert.deepEqual(session.getActiveToolNames(), ["subagent"]);
    const descriptor = session.state.tools.find(item => item.name === SUBAGENT_TOOL_NAME);
    assert.ok(descriptor);
    const { Value } = await import("typebox/value");
    assert.ok(Value.Check(descriptor.parameters, { task: "x".repeat(MAX_SUBAGENT_TASK_LENGTH) }));
    assert.equal(Value.Check(descriptor.parameters, { task: "x".repeat(MAX_SUBAGENT_TASK_LENGTH + 1) }), false);
    assert.equal(Value.Check(descriptor.parameters, { task: "fixture", command: "unavailable" }), false);
    const task = "  Сравни два показателя.\n";
    const result = await descriptor.execute("fixture-subagent", { task });
    assert.equal(result.isError, false);
    assert.deepEqual(result.details, { outcome: "returned" });
    assert.equal(JSON.stringify(result.content).includes(connection.token), false);
    assert.deepEqual(result.content, [{ type: "text", text: "Child result [скрыто]\n[Ответ субагента сокращён.]" }]);
    assert.deepEqual(received, [{ toolId: SUBAGENT_TOOL_ID, toolCallId: "fixture-subagent", args: { task } }]);
  } finally { session.dispose(); }
});

test("unknown after a written subagent call never resends, and bad or pre-cancelled calls are never written", windowsOnly, async t => {
  const { connection, received } = await listen(t, socket => socket.destroy());
  assert.deepEqual(await exchangeSubagentTool(connection, "fixture-bad", { task: "read", path: "." }),
    { kind: "rejected", reason: "invalid_request" });
  assert.deepEqual(await exchangeSubagentTool(connection, "fixture-aborted", { task: "bounded" }, AbortSignal.abort()),
    { kind: "rejected", reason: "cancelled" });
  assert.deepEqual(received, []);
  assert.deepEqual(await exchangeSubagentTool(connection, "fixture-lost", { task: "bounded" }),
    { kind: "unknown", reason: "response" });
  assert.deepEqual(received, [{ toolId: SUBAGENT_TOOL_ID, toolCallId: "fixture-lost", args: { task: "bounded" } }]);
});

test("a known pre-dispatch denial does not expose broker diagnostics", windowsOnly, async t => {
  const { connection, received } = await listen(t, socket => reply(socket, { ok: false, error: "internal process details" }));
  assert.deepEqual(await exchangeSubagentTool(connection, "fixture-denied", { task: "bounded" }),
    { kind: "rejected", reason: "denied" });
  assert.equal(received.length, 1);
});
