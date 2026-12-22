import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import type { PiActivity } from "../../packages/contracts/index.js";
import type {PiExecutionStatus} from '../../packages/contracts/activity-display.js';
import { PiWorkerSession } from "../../packages/pi-adapter/src/worker-session.js";

const provider = "worker-fixture";
const model = "worker-model";

type Recorded = {
  entries: { role: string; text: string }[];
  users: string[];
  tools: string[];
  toolCall(id: string, name: string, args: unknown): void;
  reply(text: string): void;
};

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.map((part) => {
    const entry = part as { type?: unknown; text?: unknown };
    return entry?.type === "text" && typeof entry.text === "string" ? entry.text : "";
  }).join("") : "";
}

function startProvider() {
  const calls: Recorded[] = [];
  const server: Server = createServer((request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    let body = "";
    request.setEncoding("utf8").on("data", (part: string) => { body += part; });
    request.on("end", () => {
      const payload = JSON.parse(body) as { messages?: unknown[]; tools?: unknown[] };
      const messages = (payload.messages ?? []) as { role?: string; content?: unknown }[];
      const tools = ((payload.tools ?? []) as { function?: { name?: string } }[]).map((tool) => tool.function?.name ?? "");
      response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store" });
      const base = { id: `chatcmpl-${calls.length + 1}`, object: "chat.completion.chunk", created: 1, model };
      const usage = { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 };
      const part = (delta: unknown, finish: string | null, withUsage = false) => {
        response.write(`data: ${JSON.stringify({ ...base, ...(withUsage ? { usage } : {}), choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      };
      const finish = () => {
        part({}, "stop", true);
        response.write("data: [DONE]\n\n");
        response.end();
      };
      part({ role: "assistant" }, null);
      let done = false;
      const guard = (): boolean => {
        if (done) return false;
        done = true;
        return true;
      };
      calls.push({
        entries: messages.map((entry) => ({ role: entry.role ?? "", text: messageText(entry.content) })),
        users: messages.filter((entry) => entry.role === "user").map((entry) => messageText(entry.content)),
        tools,
        toolCall(id: string, name: string, args: unknown) {
          if (!guard()) return;
          part({ tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, null);
          part({}, "tool_calls", true);
          response.write("data: [DONE]\n\n");
          response.end();
        },
        reply(text: string) {
          if (!guard()) return;
          part({ content: text }, null);
          finish();
        },
      });
    });
  });
  return { server, calls };
}

async function fixture(t: TestContext) {
  const base = resolve(tmpdir());
  const root = await mkdtemp(join(base, "pi-pa-worker-"));
  // Каталог удаляется только после закрытия worker'а: порядок хуков задаёт тест.
  const cleanup = async () => {
    if (dirname(root) === base && basename(root).startsWith("pi-pa-worker-")) {
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  };
  const providerFixture = startProvider();
  const listening = once(providerFixture.server, "listening");
  providerFixture.server.listen(0, "127.0.0.1");
  await listening;
  const address = providerFixture.server.address();
  assert.ok(address && typeof address === "object");
  t.after(async () => {
    providerFixture.server.closeAllConnections();
    const closed = once(providerFixture.server, "close");
    providerFixture.server.close();
    await closed;
  });
  const agentDir = join(root, "pi-agent");
  const cwd = join(root, "project");
  const sessionDir = join(root, "session");
  await mkdir(agentDir, { recursive: true });
  await mkdir(cwd, { recursive: true });
  await mkdir(sessionDir, { recursive: true });
  await writeFile(join(cwd, "note.txt"), "worker probe\n", "utf8");
  await writeFile(join(agentDir, "models.json"), JSON.stringify({
    providers: {
      [provider]: {
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        api: "openai-completions",
        apiKey: "fixture-only-not-a-credential",
        models: [{ id: model, name: "Worker test model", reasoning: false, input: ["text"], contextWindow: 8192, maxTokens: 256 }],
      },
    },
  }), "utf8");
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: provider, defaultModel: model }), "utf8");
  return { root, agentDir, cwd, sessionDir, calls: providerFixture.calls, cleanup };
}

// Сборка кладёт worker в dist рядом с адаптером; тест запускает именно её.
const workerPath = resolve(__dirname, "../../packages/pi-worker/src/main.js");

test("worker drives one full turn with a tool call and reports activity", { skip: process.platform !== "win32" }, async (t) => {
  const fixtureData = await fixture(t);
  const { session, state } = await PiWorkerSession.open({
    workerPath, version: 1, cwd: fixtureData.cwd, agentDir: fixtureData.agentDir, sessionDir: fixtureData.sessionDir,
    tools: ["read"], extensionPaths: [], skills: [], instructions: "",
  });
  t.after(async () => {
    await session.close();
    await fixtureData.cleanup();
  });

  assert.deepEqual(state.model, { provider, id: model, name: "Worker test model" });
  assert.deepEqual(state.tools, ["read"]);

  const deltas: string[] = [];
  const activities: PiActivity[] = [];
  const statuses:PiExecutionStatus[]=[];
  const running = session.prompt("read note.txt", (delta) => deltas.push(delta), (activity) => activities.push(activity),
    undefined,undefined,undefined,undefined,undefined,status=>statuses.push(status));

  const first = await waitForCall(fixtureData.calls, 1);
  assert.deepEqual(first.users, ["read note.txt"]);
  assert.deepEqual(first.tools, ["read"]);
  first.toolCall("call-1", "read", { path: "note.txt" });

  const second = await waitForCall(fixtureData.calls, 2);
  assert.deepEqual(second.users, ["read note.txt"]);
  second.reply("file read");

  const result = await running;
  assert.deepEqual(result, { status: "succeeded" });
  assert.deepEqual(deltas, ["file read"]);

  const toolActivity = activities.filter((entry) => entry.kind === "tool");
  assert.equal(toolActivity.length, 2);
  assert.deepEqual(toolActivity.map((entry) => entry.kind === "tool" && entry.status), ["running", "succeeded"]);
  assert.ok(activities.some((entry) => entry.kind === "usage"), "usage не пришёл");
  for(const phase of ['model','tool','writing','finishing'])assert.ok(statuses.some(status=>status.phase===phase),`Missing phase ${phase}`);

  const after = await session.getState();
  assert.equal(typeof after.sessionFile, "string");
  assert.equal(after.isStreaming, false);
});

test("worker rejects a second concurrent turn", { skip: process.platform !== "win32" }, async (t) => {
  const fixtureData = await fixture(t);
  const { session } = await PiWorkerSession.open({
    workerPath, version: 1, cwd: fixtureData.cwd, agentDir: fixtureData.agentDir, sessionDir: fixtureData.sessionDir,
    tools: ["read"], extensionPaths: [], skills: [], instructions: "",
  });
  t.after(async () => {
    await session.close();
    await fixtureData.cleanup();
  });
  const running = session.prompt("first", () => {});
  const first = await waitForCall(fixtureData.calls, 1);
  await assert.rejects(session.prompt("second", () => {}), { message: "SDK-worker has no idle session." });
  assert.equal(fixtureData.calls.length, 1);
  first.reply("answer");
  assert.deepEqual(await running, { status: "succeeded" });
});

test("worker applies one atomic configuration on the live session", { skip: process.platform !== "win32" }, async (t) => {
  const fixtureData = await fixture(t);
  const { session, state, capabilities } = await PiWorkerSession.open({
    workerPath, version: 1, cwd: fixtureData.cwd, agentDir: fixtureData.agentDir, sessionDir: fixtureData.sessionDir,
    tools: ["read"], extensionPaths: [], skills: [], instructions: "",
  });
  t.after(async () => {
    await session.close();
    await fixtureData.cleanup();
  });

  assert.equal(capabilities.protocolVersion, 1);
  assert.deepEqual(capabilities.ui, { bridge: true, methods: ["input", "notify"] });
  assert.ok(capabilities.commands.includes("configure"));
  assert.deepEqual([...state.tools], ["read"]);

  const narrowed = await session.configure(7, { activeTools: [] });
  assert.equal(narrowed.outcome, "applied");
  assert.equal(narrowed.revision, 7);
  assert.deepEqual([...narrowed.state.tools], []);
  assert.equal(narrowed.state.sessionId, state.sessionId, "сессия пересоздана");

  // Вне допуска инструмент не появляется, и расхождение видно вызывающей стороне.
  const expanded = await session.configure(8, { activeTools: ["write"] });
  assert.deepEqual([...expanded.state.tools], []);
  assert.equal(expanded.outcome, "applied");
  assert.deepEqual([...expanded.mismatchedTools], ["write"]);
  assert.deepEqual([...expanded.requestedTools ?? []], ["write"]);

  const restored = await session.configure(9, { activeTools: ["read"], thinkingLevel: "off" });
  assert.deepEqual([...restored.state.tools], ["read"]);
  assert.equal(restored.state.thinkingLevel, "off");

  const models = await session.getAvailableModels();
  assert.ok(models.some((entry) => entry.provider === provider && entry.id === model));

  const verify = await session.verifyCapabilities(["read", "write"], []);
  assert.deepEqual(verify.missingTools, ["write"]);
  assert.equal(verify.ready, false);

  // Неприменимая конфигурация не считается применённой и не роняет сессию.
  const rejected = await session.configure(10, { model: { provider: "absent", id: "none" } });
  assert.equal(rejected.outcome, "rejected");
  assert.equal(rejected.state.model?.provider, provider, "модель изменилась несмотря на отказ");
  assert.equal(rejected.state.sessionId, state.sessionId);
});

test("abort is handled while the turn waits for the provider", { skip: process.platform !== "win32" }, async (t) => {
  const fixtureData = await fixture(t);
  const { session } = await PiWorkerSession.open({
    workerPath, version: 1, cwd: fixtureData.cwd, agentDir: fixtureData.agentDir, sessionDir: fixtureData.sessionDir,
    tools: ["read"], extensionPaths: [], skills: [], instructions: "",
  });
  t.after(async () => {
    await session.close();
    await fixtureData.cleanup();
  });

  const running = session.prompt("never answered", () => {});
  await waitForCall(fixtureData.calls, 1);
  const started = Date.now();
  await session.abort();
  const abortMs = Date.now() - started;
  // Остановка не ждёт хода: провайдер не ответил ни на один запрос.
  assert.ok(abortMs < 3000, `abort занял ${abortMs} мс`);
  const result = await running;
  assert.deepEqual(result, { status: "cancelled" });
});

test("a UI question is answered while the turn is running", { skip: process.platform !== "win32" }, async (t) => {
  const fixtureData = await fixture(t);
  const requests: { requestId: string; method: string; payload: Record<string, unknown> }[] = [];
  const extension = resolve(__dirname, "../../packages/pi-adapter/src/human-question-extension.js");
  const { session, capabilities } = await PiWorkerSession.open({
    workerPath, version: 1, cwd: fixtureData.cwd, agentDir: fixtureData.agentDir, sessionDir: fixtureData.sessionDir,
    tools: ["ask_human"], extensionPaths: [extension], skills: [], instructions: "",
    onUiRequest: (request) => { requests.push(request); },
  });
  t.after(async () => {
    await session.close();
    await fixtureData.cleanup();
  });

  assert.deepEqual(capabilities.ui.methods, ["input", "notify"]);
  const running = session.prompt("ask me", () => {});
  const first = await waitForCall(fixtureData.calls, 1);
  assert.deepEqual(first.tools, ["ask_human"]);
  first.toolCall("call-1", "ask_human", { question: "Продолжить?" });

  // Вопрос должен прийти, пока ход ждёт ответа.
  const deadline = Date.now() + 10_000;
  while (requests.length === 0) {
    if (Date.now() > deadline) assert.fail("запрос UI не пришёл");
    await new Promise((done) => setTimeout(done, 10));
  }
  const question = requests[0];
  assert.equal(question.method, "input");
  assert.equal(question.payload.title, "Продолжить?");

  await session.respondToUi(question.requestId, "resolved", "да");
  const second = await waitForCall(fixtureData.calls, 2);
  const toolResult = second.entries.find((entry) => entry.role === "tool");
  assert.ok(toolResult, "провайдер не получил результат инструмента");
  assert.match(toolResult.text, /"outcome":"answered"/);
  second.reply("готово");
  assert.deepEqual(await running, { status: "succeeded" });
});

test("late UI answers are reported instead of failing the session", { skip: process.platform !== "win32" }, async (t) => {
  const fixtureData = await fixture(t);
  const requests: { requestId: string; method: string; expectsResponse: boolean }[] = [];
  const extension = resolve(__dirname, "../../packages/pi-adapter/src/human-question-extension.js");
  const { session } = await PiWorkerSession.open({
    workerPath, version: 1, cwd: fixtureData.cwd, agentDir: fixtureData.agentDir, sessionDir: fixtureData.sessionDir,
    tools: ["ask_human"], extensionPaths: [extension], skills: [], instructions: "",
    onUiRequest: (request) => { requests.push(request); },
  });
  t.after(async () => {
    await session.close();
    await fixtureData.cleanup();
  });

  const running = session.prompt("ask twice", () => {});
  const first = await waitForCall(fixtureData.calls, 1);
  first.toolCall("call-1", "ask_human", { question: "Продолжить?" });
  const deadline = Date.now() + 10_000;
  while (requests.length === 0) {
    if (Date.now() > deadline) assert.fail("запрос UI не пришёл");
    await new Promise((done) => setTimeout(done, 10));
  }
  const question = requests[0];
  assert.equal(question.expectsResponse, true);
  assert.equal(await session.respondToUi(question.requestId, "resolved", "да"), "accepted");
  // Повторный ответ на закрытый запрос — гонка, а не ошибка.
  assert.equal(await session.respondToUi(question.requestId, "resolved", "нет"), "already_resolved");
  assert.equal(await session.respondToUi("ui-unknown", "resolved", "нет"), "unknown_request");

  const second = await waitForCall(fixtureData.calls, 2);
  second.reply("готово");
  assert.deepEqual(await running, { status: "succeeded" });

  // Сессия жива и следующий ход не затронут.
  const next = session.prompt("next", () => {});
  const third = await waitForCall(fixtureData.calls, 3);
  third.reply("ok");
  assert.deepEqual(await next, { status: "succeeded" });
});

async function waitForCall(calls: Recorded[], index: number): Promise<Recorded> {
  const deadline = Date.now() + 20_000;
  while (calls.length < index) {
    if (Date.now() > deadline) assert.fail(`Запрос к провайдеру ${index} не пришёл. Всего: ${calls.length}.`);
    await new Promise((done) => setTimeout(done, 10));
  }
  return calls[index - 1];
}
