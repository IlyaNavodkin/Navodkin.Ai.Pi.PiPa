import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { BROWSER_PRESS_KEYS, isBrowserPointerInput, isBrowserScrollInput, isBrowserToolInput, MAX_BROWSER_DRAG_POINTS,
  MAX_BROWSER_POINTER_COORDINATE, MAX_BROWSER_SCROLL_DELTA, type BrowserToolInput } from "../../packages/contracts/browser.js";
import {
  browserEnvironment, executeBrowserInput, executeBrowserNavigation, executeBrowserPointer, observeBrowser, type BrowserConnection,
} from "../../packages/pi-adapter/src/browser-channel.js";
import { PiConfigurationError, startPiSession } from "../../packages/pi-adapter/src/index.js";

const windowsOnly = { skip: process.platform !== "win32" };
const target = { tabId: randomUUID(), documentId: randomUUID(), snapshotId: randomUUID(), ref: "e54" };
const tabTarget = { tabId: target.tabId, documentId: target.documentId };
const pointerTarget = { ...tabTarget, screenshotId: randomUUID() };

test("native browser input accepts the four named keys and bounded signed scrolling", () => {
  for (const key of BROWSER_PRESS_KEYS) assert.ok(isBrowserToolInput({ type: "input", target, operation: { kind: "press", key } }));
  for (const key of ["Tab", "ArrowLeft", "Ctrl+C", "enter", "\r"]) {
    assert.ok(!isBrowserToolInput({ type: "input", target, operation: { kind: "press", key } }));
  }
  assert.ok(!isBrowserToolInput({ type: "input", target: tabTarget, operation: { kind: "press", key: "Enter" } }));
  for (const deltaY of [-MAX_BROWSER_SCROLL_DELTA, -1, 1, MAX_BROWSER_SCROLL_DELTA]) {
    const request = { type: "input", target: tabTarget, operation: { kind: "scroll", deltaY }, conversationId: randomUUID() };
    assert.ok(isBrowserScrollInput(request));
    assert.ok(isBrowserToolInput(request));
  }
  for (const deltaY of [0, -0, -MAX_BROWSER_SCROLL_DELTA - 1, MAX_BROWSER_SCROLL_DELTA + 1, 0.5, Infinity, NaN, "100"]) {
    assert.ok(!isBrowserToolInput({ type: "input", target: tabTarget, operation: { kind: "scroll", deltaY } }));
  }
  assert.ok(!isBrowserScrollInput({ type: "input", target, operation: { kind: "scroll", deltaY: 100 } }));
  assert.ok(!isBrowserScrollInput({ type: "input", target: tabTarget, operation: { kind: "scroll", deltaY: 100, deltaX: 0 } }));
});

test("pointer inputs require exact screenshot scope and bounded integer points", () => {
  const clickAt = { type: "input", target: pointerTarget, operation: { kind: "click-at", x: MAX_BROWSER_POINTER_COORDINATE, y: 0 } };
  assert.ok(isBrowserPointerInput(clickAt));
  assert.ok(isBrowserToolInput(clickAt));
  assert.equal(isBrowserScrollInput(clickAt), false);
  for (const x of [-1, 0.5, MAX_BROWSER_POINTER_COORDINATE + 1, NaN, Infinity, "1"]) {
    assert.equal(isBrowserPointerInput({ ...clickAt, operation: { ...clickAt.operation, x } }), false);
  }
  for (const otherTarget of [tabTarget, target, { ...pointerTarget, ref: "e1" }, { ...pointerTarget, screenshotId: "bad" }]) {
    assert.equal(isBrowserToolInput({ ...clickAt, target: otherTarget }), false);
  }
  assert.equal(isBrowserPointerInput({ ...clickAt, operation: { ...clickAt.operation, button: "right" } }), false);
  const point = (index: number) => ({ x: index, y: index });
  const drag = (points: unknown) => ({ type: "input", target: pointerTarget, operation: { kind: "drag", points } });
  assert.ok(isBrowserToolInput(drag([point(0), point(1)])));
  assert.ok(isBrowserPointerInput(drag(Array.from({ length: MAX_BROWSER_DRAG_POINTS }, (_, index) => point(index)))));
  for (const points of [[], [point(0)], Array(MAX_BROWSER_DRAG_POINTS + 1).fill(point(1)), [point(0), ,],
    [point(0), { x: 1 }], [point(0), { ...point(1), screen: true }], [point(0), { x: 1, y: -1 }], [point(0), null]]) {
    assert.equal(isBrowserToolInput(drag(points)), false);
  }
});

async function listen(t: TestContext, receive: (request: unknown) => unknown): Promise<BrowserConnection> {
  const connection = { endpoint: `\\\\.\\pipe\\pi-pa-browser-input-${randomUUID()}`, token: randomUUID() };
  const server = createServer((socket) => {
    let text = "";
    socket.setEncoding("utf8").on("data", (part) => {
      text += part;
      if (!text.includes("\n")) return;
      const { token, ...request } = JSON.parse(text);
      assert.equal(token === connection.token, true);
      const reply = receive(request);
      if (reply === undefined) socket.destroy();
      else socket.end(JSON.stringify(reply) + "\n");
    });
  });
  await new Promise<void>((ready, reject) => server.once("error", reject).listen(connection.endpoint, ready));
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  return connection;
}

test("preserves scoped element references from a structured browser snapshot", windowsOnly, async (t) => {
  const result = {
    kind: "snapshot", url: "https://example.test/", title: "Input fixture",
    tabId: target.tabId, documentId: target.documentId, snapshotId: target.snapshotId,
    items: [{ role: "button", name: "Fixture button", ref: target.ref }],
  };
  const connection = await listen(t, () => ({ ok: true, result }));
  assert.deepEqual(await observeBrowser(connection, "snapshot",tabTarget), result);
});

test("an input reply with a lost result is unknown and is not resubmitted", windowsOnly, async (t) => {
  const sent: unknown[] = [];
  const connection = await listen(t, (request) => { sent.push(request); });
  const result = await executeBrowserInput(connection, target, { kind: "click" });
  assert.deepEqual(sent, [{ type: "input", target, operation: { kind: "click" } }]);
  assert.equal(result.outcome, "unknown");
  assert.equal(result.actionId, undefined);
});

test("a lost browser navigation result is unknown and sends one wire request", windowsOnly, async (t) => {
  const sent: unknown[] = [];
  const connection = await listen(t, request => { sent.push(request); });
  const active = { tabId: target.tabId, documentId: target.documentId };
  const operation = { kind: "tab-new", url: "https://example.test/next" } as const;
  const result = await executeBrowserNavigation(connection, active, operation);
  assert.deepEqual(sent, [{ type: "input", target: active, operation }]);
  assert.equal(result.outcome, "unknown");
  assert.equal(result.actionId, undefined);
});

test("a lost pointer result is unknown and sends one wire request", windowsOnly, async t => {
  const sent: unknown[] = [];
  const connection = await listen(t, request => { sent.push(request); });
  const operation = { kind: "drag" as const, points: [{ x: 7, y: 8 }, { x: 50, y: 51 }] };
  const result = await executeBrowserPointer(connection, pointerTarget, operation);
  assert.deepEqual(sent, [{ type: "input", target: pointerTarget, operation }]);
  assert.equal(result.outcome, "unknown");
  assert.equal(result.actionId, undefined);
  assert.match(result.message, /Не повторяйте/);
});

test("browser input capability cannot grant browser observation on its own", async () => {
  await assert.rejects(startPiSession({
    cwd: "\0", sessionDir: "\0",
    agent: {
      name: "Input fixture", description: "", avatar: "initials", avatarTone: "fern", model: "default",
      thinking: "default", instructions: "", piTools: ["browser_input"], mcpTools: [],
    },
  }), PiConfigurationError);
});

test("pinned Pi declares input tools only with the explicit capability and sends scoped fill", windowsOnly, async (t) => {
  const actionId = randomUUID();
  const sent: unknown[] = [];
  const connection = await listen(t, (request) => {
    sent.push(request);
    return { ok: true, result: { kind: "input", actionId, outcome: "stale_ref", message: "private fixture detail" } };
  });
  const env = {
    PI_OFFLINE: "1", [browserEnvironment.endpoint]: connection.endpoint, [browserEnvironment.token]: connection.token,
    [browserEnvironment.input]: "",
  };
  for (const [name, value] of Object.entries(env)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  const base = resolve(tmpdir());
  const cwd = await mkdtemp(join(base, "pi-pa-browser-input-sdk-"));
  t.after(async () => {
    if (dirname(cwd) === base && basename(cwd).startsWith("pi-pa-browser-input-sdk-")) {
      await rm(cwd, { force: true, recursive: true });
    }
  });
  const { createAgentSession, DefaultResourceLoader, SettingsManager, SessionManager } = await import("@earendil-works/pi-coding-agent");
  const names = ["browser_click", "browser_fill", "browser_screenshot", "browser_snapshot"];
  async function startSdk() {
    const resourceLoader = new DefaultResourceLoader({
      cwd, agentDir: cwd, settingsManager: SettingsManager.create(cwd, cwd, { projectTrusted: false }),
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      systemPrompt: "", appendSystemPrompt: [""],
      additionalExtensionPaths: [resolve(__dirname, "../../packages/pi-adapter/src/browser-extension.js")],
    });
    await resourceLoader.reload();
    return createAgentSession({ cwd, agentDir: cwd, resourceLoader, sessionManager: SessionManager.inMemory(cwd), tools: names });
  }
  const readOnly = await startSdk();
  try {
    assert.deepEqual(readOnly.session.getActiveToolNames().sort(), ["browser_screenshot", "browser_snapshot"]);
  } finally {
    readOnly.session.dispose();
  }
  process.env[browserEnvironment.input] = "1";
  const withInput = await startSdk();
  try {
    assert.deepEqual(withInput.session.getActiveToolNames().sort(), names);
    const fill = withInput.session.state.tools.find((tool) => tool.name === "browser_fill");
    assert.ok(fill);
    assert.equal(fill.parameters.additionalProperties, false);
    assert.deepEqual(Object.keys(fill.parameters.properties).sort(), ["documentId", "ref", "snapshotId", "tabId", "text"]);
    const operation = { kind: "fill", text: "Fixture input" } as const;
    const result = await fill.execute("fixture-fill", { ...target, text: operation.text });
    assert.deepEqual(sent, [{ type: "input", target, operation } satisfies BrowserToolInput]);
    assert.equal(result.content[0]?.type, "text");
    if (result.content[0]?.type !== "text") assert.fail("Missing browser tool response");
    const output = JSON.parse(result.content[0].text);
    assert.equal(output.actionId, actionId);
    assert.equal(output.outcome, "stale_ref");
    assert.doesNotMatch(output.message, /private fixture/);
  } finally {
    withInput.session.dispose();
  }
});
