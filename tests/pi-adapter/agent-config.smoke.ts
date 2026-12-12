import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { AgentSettings } from "../../packages/contracts/index.js";
import { listPiModels, PiConfigurationError, startPiSession } from "../../packages/pi-adapter/src/index.js";

async function run(): Promise<void> {
  process.env.PI_OFFLINE = "1";
  const tmp = resolve(tmpdir());
  const root = await mkdtemp(join(tmp, "pi-pa-agent-config-"));
  try {
    const cwd = join(root, "project");
    const sessionDir = join(root, "session");
    await mkdir(cwd);

    const models = await listPiModels({ cwd });
    assert.ok(models.length > 0, "У Pi нет настроенных моделей для проверки конфигурации.");
    assert.ok(models.every((model) => Object.keys(model).sort().join() === "id,name,thinking"));
    const model = models.find(({ id }) => id.split("/").length > 2) ?? models[0];
    const instructions = join(cwd, "текст-похожий-на-путь.md");
    const agent: AgentSettings = {
      name: "Smoke", description: "", avatar: "initials", avatarTone: "fern", model: model.id,
      thinking: process.argv[2] ?? "default", instructions, piTools: [], mcpTools: [],
    };

    const session = await startPiSession({ cwd, sessionDir, agent });
    try {
      const dirs = (await readdir(sessionDir)).filter((name) => name.startsWith("pi-instructions-"));
      assert.equal(dirs.length, 1);
      assert.equal(await readFile(join(sessionDir, dirs[0], "instructions.md"), "utf8") === instructions, true);
    } finally {
      await session.close();
    }
    assert.ok((await readdir(sessionDir)).every((name) => !name.startsWith("pi-instructions-")));

    await assert.rejects(startPiSession({
      cwd, sessionDir, agent: { ...agent, model: "pi-pa-unavailable-provider/pi-pa-unavailable-model" },
    }), PiConfigurationError);
    assert.ok((await readdir(sessionDir)).every((name) => !name.startsWith("pi-instructions-")));
    assert.equal((await readdir(cwd)).length, 0);
    console.log(`Проверены метаданные ${models.length} моделей Pi, применение конфигурации и удаление временных инструкций.`);
  } finally {
    if (dirname(root) === tmp && basename(root).startsWith("pi-pa-agent-config-")) {
      await rm(root, { force: true, recursive: true });
    }
  }
}

void run().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Проверка конфигурации Pi завершилась ошибкой.");
  process.exitCode = 1;
});
