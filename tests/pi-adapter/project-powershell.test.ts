import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import { createProjectShell } from "../../packages/pi-adapter/src/project-shell.js";
import { isRecord } from "../../packages/pi-adapter/src/session.js";

const windowsOnly = { skip: process.platform !== "win32" };
const forbiddenEnv = new Set(["PI_PA_TEST_MUTATION_TOKEN"]);

test("Pi PowerShell uses the selected project, drops private variables, and reports the exit code", windowsOnly, async t => {
  const project = await realpath(await mkdtemp(join(tmpdir(), "pi-pa shell project-")));
  t.after(() => rm(project, { recursive: true, force: true }));
  process.env.PI_PA_TEST_MUTATION_TOKEN = "private";
  t.after(() => { delete process.env.PI_PA_TEST_MUTATION_TOKEN; });
  const tool = await createProjectShell(project, "powershell", forbiddenEnv);
  const context = { cwd: tmpdir() } as ExtensionToolContext;
  const run = (command: string) => tool.execute("shell", { command }, undefined, undefined, context);
  const result = await run("$PWD.Path; if (Test-Path Env:PI_PA_TEST_MUTATION_TOKEN) { exit 11 }");
  assert.notEqual(result.isError, true);
  assert.ok(isRecord(result.structuredContent));
  assert.equal(result.structuredContent.exit_code, 0);
  assert.equal(String(result.structuredContent.output).trim(), project);
  const shellHome = await run("$PSHOME");
  assert.ok(isRecord(shellHome.structuredContent));
  assert.equal(String(shellHome.structuredContent.output).trim().toLowerCase(),
    join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0").toLowerCase());
  const failure = await run("Write-Output 'before failure'; exit 7");
  assert.equal(failure.isError, true);
  assert.ok(isRecord(failure.structuredContent));
  assert.equal(failure.structuredContent.exit_code, 7);
  assert.match(String(failure.structuredContent.output), /before failure/);
});

test("PowerShell timeout is unknown and a cancelled dispatch is rejected", windowsOnly, async () => {
  const project = await realpath(tmpdir());
  const tool = await createProjectShell(project, "powershell", forbiddenEnv);
  const context = { cwd: project } as ExtensionToolContext;
  const cancelled = await tool.execute("cancelled", { command: "exit 0" }, AbortSignal.abort(), undefined, context);
  assert.equal(cancelled.isError, true);
  assert.equal(cancelled.details?.outcome, "rejected");
  const timeout = await tool.execute("timeout", { command: "Start-Sleep -Seconds 6", timeout: 1 }, undefined, undefined, context);
  assert.equal(timeout.isError, true);
  assert.equal(timeout.details?.outcome, "unknown");
  assert.match(timeout.content[0]?.type === "text" ? timeout.content[0].text : "", /Do not retry automatically/);
});
