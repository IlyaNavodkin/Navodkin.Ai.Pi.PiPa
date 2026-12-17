import assert from "node:assert/strict";
import { mkdtemp, realpath, rename, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import { createProjectShell } from "../../packages/pi-adapter/src/project-shell.js";
import { isRecord } from "../../packages/pi-adapter/src/session.js";

const mac = { skip: process.platform !== "darwin", timeout: 10_000 };

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-pa bash-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "project");
  await mkdir(cwd);
  const tool = await createProjectShell(cwd, "bash", new Set());
  const context = { cwd: root } as ExtensionToolContext;
  return { cwd, root, tool, context };
}

test("Bash uses the project, strips sensitive environment and returns both streams and status", mac, async t => {
  const { cwd, tool, context } = await fixture(t);
  const startup = join(cwd, "startup.sh");
  await writeFile(startup, "exit 99\n");
  for (const [key, value] of Object.entries({ BASH_ENV: startup, PIPA_SUBAGENT_TOKEN: "fixture", PI_PA_BROWSER_TOKEN: "fixture",
    PIPA_MCP_TOKEN: "fixture", PI_PA_PROJECT_TOOLS: "bash", PI_SESSION_FILE: "fixture", OPENAI_API_KEY: "fixture" })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const command = 'test "$BASH" = /bin/bash && test -z "$BASH_ENV$PIPA_SUBAGENT_TOKEN$PI_PA_BROWSER_TOKEN$PIPA_MCP_TOKEN$PI_PA_PROJECT_TOOLS$PI_SESSION_FILE$OPENAI_API_KEY" && pwd';
  const success = await tool.execute("ok", { command }, undefined, undefined, context);
  assert.equal(success.details?.outcome, "applied");
  assert.ok(isRecord(success.structuredContent));
  assert.equal(String(success.structuredContent.output).trim(), cwd);
  const failure = await tool.execute("fail", { command: "echo out; echo err >&2; exit 7" }, undefined, undefined, context);
  assert.equal(failure.details?.outcome, "failed");
  assert.ok(isRecord(failure.structuredContent));
  assert.equal(failure.structuredContent.exit_code, 7);
  assert.match(String(failure.structuredContent.output), /out/);
  assert.match(String(failure.structuredContent.output), /err/);
});

test("Bash rejects invalid timeouts, cancellation before launch, and a replaced project", mac, async t => {
  const { cwd, root, tool, context } = await fixture(t);
  const run = (timeout: number, signal?: AbortSignal) => tool.execute("test", { command: "true", timeout }, signal, undefined, context);
  for (const timeout of [0, -1, 121, NaN]) assert.equal((await run(timeout)).details?.outcome, "rejected");
  assert.equal((await run(1, AbortSignal.abort())).details?.outcome, "rejected");
  await rename(cwd, join(root, "old"));
  await mkdir(cwd);
  assert.equal((await run(1)).details?.outcome, "rejected");
});

test("Bash cancellation after output and timeout leave the outcome unknown", mac, async t => {
  const { tool, context } = await fixture(t);
  const controller = new AbortController();
  const cancelled = await tool.execute("aborted", { command: "echo started; sleep 15" }, controller.signal,
    update => { if (update.content.length) controller.abort(); }, context);
  assert.ok(controller.signal.aborted);
  assert.equal(cancelled.details?.outcome, "unknown");
  const timeout = await tool.execute("timeout", { command: "sleep 15", timeout: 0.2 }, undefined, undefined, context);
  assert.equal(timeout.details?.outcome, "unknown");
  assert.match(timeout.content[0]?.type === "text" ? timeout.content[0].text : "", /Do not retry automatically/);
});
