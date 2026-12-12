const assert = require("node:assert/strict");
const { mkdir, mkdtemp, readdir, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { basename, dirname, join, resolve } = require("node:path");
const { startPiSession } = require("../../dist/packages/pi-adapter/src/index.js");

const live = process.argv.includes("--live");
const expected = "PI_SMOKE_OK";

async function run() {
  const tempDir = resolve(tmpdir());
  const root = await mkdtemp(join(tempDir, "pi-pa-smoke-"));
  const cwd = join(root, "project");
  const sessionDir = join(root, "transcript");
  let session;
  try {
    await mkdir(cwd);
    session = await startPiSession({ cwd, sessionDir });
    console.log("PASS: Pi RPC startup and session state");
    if (!live) return;

    let response = "";
    let timeout;
    try {
      const deadline = new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error("The Pi provider smoke deadline elapsed.")), 45_000);
      });
      const turn = session.prompt(`Reply with the exact text ${expected}. Do not use any tools.`, (delta) => {
        response += delta;
      });
      const outcome = await Promise.race([turn, deadline]);
      if (outcome.status !== "succeeded") throw new Error(outcome.error ?? "Pi did not complete the prompt.");
      if (response.trim() !== expected) throw new Error("The provider returned unexpected smoke text.");
      console.log("PASS: live Pi prompt, text deltas, and settled outcome");
    } finally {
      clearTimeout(timeout);
    }

    await session.close();
    const filesBefore = await readdir(sessionDir);
    assert.equal(filesBefore.filter((name) => name.endsWith(".jsonl")).length, 1);
    session = await startPiSession({ cwd, sessionDir });
    await session.close();
    assert.deepEqual(await readdir(sessionDir), filesBefore);
    assert.equal((await readdir(cwd)).length, 0);
    console.log("PASS: restart opened the existing transcript without writing to the project");
  } finally {
    await session?.close();
    if (dirname(root) === tempDir && basename(root).startsWith("pi-pa-smoke-")) {
      await rm(root, { force: true, recursive: true });
    }
  }
}

run().catch((error) => {
  console.error("Pi smoke failed:", error instanceof Error ? error.message : "unknown error");
  process.exitCode = 1;
});
