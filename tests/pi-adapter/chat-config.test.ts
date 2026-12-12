import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import test from "node:test";
import type { AgentSettings } from "../../packages/contracts/index.js";
import { PiConfigurationError, preparePiSession, startPiSession } from "../../packages/pi-adapter/src/index.js";

test("pinned Pi reports chat overrides, preserves agent instructions and compacts an empty chat as a no-op", async () => {
  const tmp = resolve(tmpdir());
  const root = await mkdtemp(join(tmp, "pi-pa-chat-config-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  const agentDir = join(root, "pi");
  const cwd = join(root, "project");
  const sessionDir = join(root, "session");
  const settings = { defaultProvider: "fixture", defaultModel: "basic", defaultThinkingLevel: "medium" };
  const model = "fixture/namespace/reasoning";
  const agent: AgentSettings = {
    name: "Fixture", description: "", avatar: "initials", avatarTone: "fern", model: "unavailable/provider",
    thinking: "high", instructions: "Instructions from the published revision.", piTools: ["read"], mcpTools: [],
  };
  try {
    await mkdir(agentDir);
    await mkdir(cwd);
    await writeFile(join(agentDir, "settings.json"), JSON.stringify(settings));
    await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: {
      fixture: { api: "openai-completions", baseUrl: "http://127.0.0.1:1/v1", apiKey: "fixture-key",
        models: [{ id: "basic" }, { id: "namespace/reasoning", reasoning: true }] },
    } }));
    process.env.PI_CODING_AGENT_DIR = agentDir;

    for (const [requested, applied] of [["default", "medium"], ["low", "low"]]) {
      const session = await startPiSession({ cwd, sessionDir, agent, configuration: { model, thinking: requested } });
      try {
        assert.deepEqual(session.appliedConfiguration, { model, thinking: applied });
        const launch = await preparePiSession({cwd,sessionDir,agent,configuration:{model,thinking:requested}});
        assert.equal(launch.instructions,agent.instructions);
        assert.equal(await session.compact?.(), "not_needed");
      } finally {
        await session.close();
      }
    }
    await assert.rejects(startPiSession({ cwd, sessionDir, agent, configuration: { model: "fixture/basic", thinking: "high" } }),
      PiConfigurationError);
    assert.ok((await readdir(sessionDir)).every(name => !name.startsWith("pi-instructions-")));
    assert.deepEqual(JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8")), settings);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    if (dirname(root) === tmp && basename(root).startsWith("pi-pa-chat-config-")) {
      await rm(root, { force: true, recursive: true });
    }
  }
});

test("Pi refuses mutation tools when the registered project path now redirects to another directory", async t => {
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, "pi-pa-chat-config-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const project = join(root, "project");
  const other = join(root, "other");
  const sessionDir = join(root, "session");
  await mkdir(other);
  await symlink(other, project, process.platform === "win32" ? "junction" : "dir");
  const agent: AgentSettings = {
    name: "Fixture", description: "", avatar: "initials", avatarTone: "fern", model: "fixture/default",
    thinking: "default", instructions: "", piTools: ["write"], mcpTools: [],
  };
  await assert.rejects(startPiSession({ cwd: project, sessionDir, agent }), /Расположение папки проекта изменилось/);
  await assert.rejects(readdir(sessionDir), { code: "ENOENT" });
});
