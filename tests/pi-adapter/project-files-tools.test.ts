import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { link, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, parse } from "node:path";
import test, { type TestContext } from "node:test";
import { createProjectWriteTools, ProjectFileMutationUnknownError } from "../../packages/pi-adapter/src/project-files-tools.js";

async function fixture(t: TestContext) {
  const base = await realpath(tmpdir());
  const directory = await mkdtemp(join(base, "pipa-project-write-tools-"));
  t.after(async () => {
    const target = await realpath(directory);
    assert.equal(dirname(target), base);
    assert.ok(basename(target).startsWith("pipa-project-write-tools-"));
    await rm(target, { force: true, recursive: true });
  });
  const root = join(directory, "work");
  const outside = join(directory, "work-other");
  await Promise.all([mkdir(root), mkdir(outside)]);
  const tools = await createProjectWriteTools(root);
  const context = { cwd: outside } as Parameters<typeof tools.edit.execute>[4];
  return {
    root, outside, tools,
    edit: (path: string, edits = [{ oldText: "first", newText: "updated" }], signal?: AbortSignal) =>
      tools.edit.execute("edit-test", { path, edits }, signal, undefined, context),
    write: (path: string, content = "changed", signal?: AbortSignal) =>
      tools.write.execute("write-test", { path, content }, signal, undefined, context),
  };
}

test("Pi write creates nested project paths, accepts in-project absolute paths and replaces whole file contents", async t => {
  const { root, outside, write } = await fixture(t);
  const file = join(root, "docs", "deep", "пример.txt");
  const created = await write("./docs/deep/пример.txt", "длинный текст\n");
  assert.match(JSON.stringify(created.content), /Successfully wrote/);
  assert.equal(await readFile(file, "utf8"), "длинный текст\n");
  const absolute = process.platform === "win32" ? file.replaceAll("\\", "/") : file;
  await write(absolute, "x");
  assert.equal(await readFile(file, "utf8"), "x");
  await assert.rejects(lstat(join(outside, "docs")), { code: "ENOENT" });
});

test("Pi edit preserves BOM and CRLF, accepts multiple exact edits and rejects duplicate matches", async t => {
  const { root, tools, edit, write } = await fixture(t);
  const file = join(root, "result.txt");
  await write(file, "\ufefffirst\r\nkeep\r\nlast\r\n");
  const result = await edit("result.txt", [{ oldText: "first", newText: "one" }, { oldText: "last", newText: "two" }]);
  assert.match(result.details?.patch ?? "", /\+one/);
  assert.equal(await readFile(file, "utf8"), "\ufeffone\r\nkeep\r\ntwo\r\n");
  assert.deepEqual(tools.edit.prepareArguments?.({ path: "result.txt", oldText: "one", newText: "three" }),
    { path: "result.txt", edits: [{ oldText: "one", newText: "three" }] });

  await write(file, "first\nfirst\n");
  await assert.rejects(edit(file), /occurrences|unique/i);
  assert.equal(await readFile(file, "utf8"), "first\nfirst\n");
});

test("Pi write and edit reject parent escapes, sibling paths, protected Git metadata and Windows aliases", async t => {
  const { root, outside, edit, write } = await fixture(t);
  const external = join(outside, "external.txt");
  const git = join(root, ".git", "config");
  await mkdir(dirname(git));
  await Promise.all([writeFile(external, "first"), writeFile(git, "first")]);
  const paths = [
    "../work-other/external.txt", external, ".", ".git/config", ".GiT/config", "deep/.git/config",
    "filename:stream", "NUL.txt", "COM¹", "alias./output.txt", "a\0b",
  ];
  if (process.platform === "win32") {
    const drive = parse(root).root.slice(0, 2);
    paths.push(`${drive}relative.txt`, `\\root-relative.txt`, `\\\\?\\${root}\\device.txt`);
  }
  for (const badPath of paths) {
    await assert.rejects(write(badPath), /protected path/, badPath);
    await assert.rejects(edit(badPath), /protected path/, badPath);
  }
  assert.equal(await readFile(external, "utf8"), "first");
  assert.equal(await readFile(git, "utf8"), "first");
  await assert.rejects(lstat(join(root, "deep")), { code: "ENOENT" });
  await assert.rejects(createProjectWriteTools(dirname(git)), /protected path/);
});

test("Pi write and edit reject project directory links and hard-linked files", async t => {
  const { root, outside, edit, write } = await fixture(t);
  const external = join(outside, "shared.txt");
  await writeFile(external, "first");
  await symlink(outside, join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
  await link(external, join(root, "hard.txt"));
  for (const badPath of ["linked/shared.txt", "hard.txt"]) {
    await assert.rejects(edit(badPath), /protected path/);
    await assert.rejects(write(badPath), /protected path/);
  }
  await assert.rejects(write("linked/new/file.txt"), /protected path/);
  await assert.rejects(lstat(join(outside, "new")), { code: "ENOENT" });
  assert.equal(await readFile(external, "utf8"), "first");
  await assert.rejects(createProjectWriteTools(join(root, "linked")), /protected path/);
});

test("Pi checks the original project identity, handles cancellation before effects, and refuses binary edits", async t => {
  const { root, edit, write } = await fixture(t);
  const binary = join(root, "not-text.txt");
  const bytes = Buffer.from([0x66, 0x69, 0x72, 0x73, 0x74, 0, 0xff]);
  await writeFile(binary, bytes);
  await assert.rejects(edit(binary), /UTF-8 text file/);
  assert.deepEqual(await readFile(binary), bytes);
  const invalidUtf8 = Buffer.from([0xc3, 0x28]);
  await writeFile(binary, invalidUtf8);
  await assert.rejects(edit(binary), /UTF-8 text file/);
  assert.deepEqual(await readFile(binary), invalidUtf8);
  await assert.rejects(write("cancel/test.txt", "text", AbortSignal.abort()), { name: "AbortError" });
  await assert.rejects(lstat(join(root, "cancel")), { code: "ENOENT" });

  await rename(root, join(dirname(root), "old-work"));
  await mkdir(root);
  await assert.rejects(write("new.txt"), /changed during the operation/);
  await assert.rejects(lstat(join(root, "new.txt")), { code: "ENOENT" });
});

test("Pi refuses an oversized write before creating parent directories", async t => {
  const { root, write } = await fixture(t);
  await assert.rejects(write("oversized/text.txt", "я".repeat(4 * 1024 * 1024 + 1)), /8 MiB project write limit/);
  await assert.rejects(lstat(join(root, "oversized")), { code: "ENOENT" });
});

test("Pi reports an unknown outcome after writing begins and never retries the mutation", async t => {
  const { root, write } = await fixture(t);
  const file = join(root, "uncertain.txt");
  await writeFile(file, "original tail");
  const open = fs.open;
  let attempts = 0;
  t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (args[0] === file) {
      t.mock.method(handle, "truncate", async () => {
        attempts += 1;
        throw new Error("fixture could not confirm new length");
      });
    }
    return handle;
  });
  await assert.rejects(write(file, "changed"), ProjectFileMutationUnknownError);
  assert.equal(attempts, 1);
  assert.ok((await readFile(file, "utf8")).startsWith("changed"));
});

test("Pi serializes concurrent exact edits to a common project file", async t => {
  const { root, edit, write } = await fixture(t);
  const file = join(root, "file.txt");
  await write(file, "first\nlast\n");
  await Promise.all([
    edit("file.txt", [{ oldText: "first", newText: "one" }]),
    edit(file, [{ oldText: "last", newText: "two" }]),
  ]);
  assert.equal(await readFile(file, "utf8"), "one\ntwo\n");
});
