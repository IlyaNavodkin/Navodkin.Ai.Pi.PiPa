import { createHash } from "node:crypto";
import { dirname, isAbsolute } from "node:path";
import { isProjectFileSegment, isProjectPathShape, MAX_PROJECT_PREVIEW_BYTES } from "../../contracts/files.js";
import { ASK_PROJECT_TOOLS, type AskProjectTool } from "../../contracts/chat-policy.js";
import { checkProjectPath, listProjectFiles, readProjectBytes, textPreview } from "../../core/project-files.js";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };

export type ApprovedSkillFile = { filePath: string; sha256: string };
export type ProjectInspectionOptions = { skillFiles: readonly ApprovedSkillFile[] };
type ReadResult = { text: string; isError: boolean };
const byteLimit = 16 * 1024;
const maxWalk = 1200;
const maxDepth = 10;
const maxGrepFiles = 128;
const maxPathText = 4096;
const allowedFields: Record<AskProjectTool, readonly string[]> = {
  read: ["path", "offset", "limit"], grep: ["pattern", "path", "glob", "literal", "ignoreCase", "context", "limit"],
  find: ["pattern", "path", "limit"], ls: ["path", "limit"],
};
const protectedNames = new Set([
  ".git", ".hg", ".svn", ".pi", ".agents", ".codex", ".aws", ".ssh", ".gnupg", ".npmrc", ".netrc", ".pypirc",
  ".kube", ".docker", ".azure", ".credentials", "auth.json", "credentials.json", "id_rsa", "id_ed25519",
]);
const denied = "Ask permits only readable UTF-8 project files or the approved SKILL.md. The path is unavailable or not allowed.";
const omitted = "\n[Ask output was limited. Narrow the path/search or request the next lines.]";
const okay = (text: string): ReadResult => ({ text, isError: false });
const refused = (text: string): ReadResult => ({ text, isError: true });
function safeName(name: string): boolean {
  const lower = name.toLowerCase();
  return isProjectFileSegment(name) && !protectedNames.has(lower) && lower !== ".env" && !lower.startsWith(".env.") &&
    !/\.(?:pem|pfx|p12|key)$/i.test(lower);
}
function inputPath(value: unknown): string[] | undefined {
  if (typeof value !== "string" || value.length > maxPathText || value.startsWith("~")) return;
  const path = value.replaceAll("\\", "/");
  if (path.startsWith("/")) return;
  const pieces = path.split("/").filter(segment => segment !== "." && segment.length > 0);
  if (!isProjectPathShape(pieces) || !pieces.every(safeName)) return;
  return pieces;
}
function argsRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function count(value: unknown, fallback: number, min: number, max: number): number | undefined {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) return;
  return value;
}
function boundedText(value: string): string {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length <= byteLimit) return value;
  let end = byteLimit - Buffer.byteLength(omitted);
  // Don't split a UTF-8 code point.
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8") + omitted;
}
function normalizeGlob(value: unknown): string[] | undefined {
  if (typeof value !== "string" || !value || value.length > 200 || /[\u0000-\u001f\\:<>"|\[\]{}]/u.test(value)) return;
  const parts = value.split("/");
  if (parts.length > maxDepth || parts.some(part => !part || part === "." || part === "..")) return;
  return parts;
}
function matchComponent(pattern: string, value: string): boolean {
  let a = 0, b = 0, star = -1, restart = 0;
  while (b < value.length) {
    if (pattern[a] === "?" || pattern[a] === value[b]) { a++; b++; }
    else if (pattern[a] === "*") { star = a++; restart = b; }
    else if (star >= 0) { a = star + 1; b = ++restart; }
    else return false;
  }
  while (pattern[a] === "*") a++;
  return a === pattern.length;
}
function matches(glob: readonly string[], paths: readonly string[]): boolean {
  if (glob.length === 1) return matchComponent(glob[0], paths.at(-1) ?? "");
  // Dynamic programming keeps even user-supplied ** patterns bounded. Never execute a shell or a regexp.
  let previous = new Array<boolean>(paths.length + 1).fill(false);
  previous[0] = true;
  for (const component of glob) {
    const current = new Array<boolean>(paths.length + 1).fill(false);
    if (component === "**") {
      current[0] = previous[0];
      for (let i = 1; i < current.length; i++) current[i] = previous[i] || current[i - 1];
    } else {
      for (let i = 1; i < current.length; i++) current[i] = previous[i - 1] && matchComponent(component, paths[i - 1]);
    }
    previous = current;
  }
  return previous[paths.length];
}

export async function createProjectInspection(cwd: string, skillFiles: readonly ApprovedSkillFile[] = []) {
  if (process.platform === "win32" && !/^[a-z]:[\\/]/iu.test(cwd)) {
    throw new Error("Ask requires a local project directory.");
  }
  const root = await checkProjectPath(cwd, []);
  if (root.status !== "ok" || !root.stats.isDirectory() || root.stats.ino === 0n) {
    throw new Error("Ask could not confirm the project directory.");
  }
  const rootPath = root.path;
  const exactSkills = new Map<string, ApprovedSkillFile>();
  for (const file of skillFiles) {
    if (typeof file.filePath !== "string" || !isAbsolute(file.filePath) || /^[\\/]{2}/u.test(file.filePath) ||
        !/(?:^|[\\/])SKILL\.md$/u.test(file.filePath) || file.filePath.length > maxPathText ||
        !/^[a-f0-9]{64}$/u.test(file.sha256) || exactSkills.has(file.filePath)) {
      throw new Error("Ask could not confirm an approved skill file.");
    }
    exactSkills.set(file.filePath, file);
  }
  const rootUnchanged = async (): Promise<boolean> => {
    const current = await checkProjectPath(rootPath, []);
    return current.status === "ok" && current.stats.isDirectory() &&
      current.stats.ino === root.stats.ino && current.stats.dev === root.stats.dev;
  };
  const display = (segments: string[]) => segments.join("/");
  const walkEntry = async (directory: string[]) => {
    const result = await listProjectFiles(rootPath, directory);
    if (result.status !== "ok") return;
    return { truncated: result.truncated, entries: result.entries.filter(entry =>
      entry.type !== "blocked" && safeName(entry.name) && isProjectPathShape([...directory, entry.name])) };
  };
  async function read(args: Record<string, unknown>, signal?: AbortSignal): Promise<ReadResult> {
    const offset = count(args.offset, 1, 1, MAX_PROJECT_PREVIEW_BYTES + 1);
    const limit = count(args.limit, 400, 1, 1000);
    if (offset === undefined || limit === undefined || typeof args.path !== "string" || !args.path) return refused("Invalid read path or line range.");
    const skill = exactSkills.get(args.path);
    let bytes: Awaited<ReturnType<typeof readProjectBytes>>;
    if (skill) {
      // Only the exact selected frozen Markdown file is an exception to the project-relative rule.
      const snapshotDirectory = dirname(dirname(skill.filePath));
      if ((await checkProjectPath(snapshotDirectory, ["disabled"])).status !== "not_found") return refused(denied);
      bytes = await readProjectBytes(dirname(skill.filePath), ["SKILL.md"], MAX_PROJECT_PREVIEW_BYTES);
      if (bytes.status !== "ok" || createHash("sha256").update(bytes.bytes).digest("hex") !== skill.sha256 ||
          (await checkProjectPath(snapshotDirectory, ["disabled"])).status !== "not_found") return refused(denied);
    } else {
      const segments = inputPath(args.path);
      if (!segments?.length) return refused(denied);
      bytes = await readProjectBytes(rootPath, segments, MAX_PROJECT_PREVIEW_BYTES);
    }
    if (signal?.aborted || bytes.status !== "ok") return refused(denied);
    const decoded = textPreview(bytes.bytes);
    if (decoded.status !== "ok") return refused(denied);
    const lines = decoded.text.split(/\r?\n/u);
    if (offset > lines.length) return okay("The file has fewer lines than the requested offset.");
    const end = Math.min(lines.length, offset - 1 + limit);
    return okay(boundedText(lines.slice(offset - 1, end).join("\n") + (end < lines.length ? "\n[More lines are available. Next offset: " + (end + 1) + "]" : "")));
  }
  async function scan(name: "grep" | "find" | "ls", args: Record<string, unknown>, signal?: AbortSignal): Promise<ReadResult> {
    const base = inputPath(args.path === undefined ? "." : args.path);
    const requestedLimit = count(args.limit, name === "ls" ? 128 : 80, 1, 256);
    if (!base || requestedLimit === undefined) return refused(denied);
    const limit = requestedLimit;
    const checked = await checkProjectPath(rootPath, base);
    if (checked.status !== "ok") return refused(denied);
    if (name === "ls") {
      const list = checked.stats.isDirectory() && await walkEntry(base);
      if (!list) return refused(denied);
      const entries = list.entries.slice(0, limit).map(entry => entry.name + (entry.type === "directory" ? "/" : ""));
      return okay(boundedText((entries.join("\n") || "No visible project entries.") + (list.truncated || list.entries.length > limit ? omitted : "")));
    }
    const glob = normalizeGlob(name === "find" ? args.pattern : args.glob === undefined ? "*" : args.glob);
    if (!glob) return refused("Use a local glob with *, ? or a ** directory segment.");
    if (!checked.stats.isDirectory() && (name !== "grep" || !checked.stats.isFile() || checked.stats.nlink !== 1n)) return refused(denied);
    const query = args.pattern;
    const context = count(args.context, 0, 0, 3);
    if (name === "grep" && (typeof query !== "string" || !query || query.length > 240 || /[\u0000-\u001f]/u.test(query) ||
        args.literal !== undefined && args.literal !== true || args.ignoreCase !== undefined && typeof args.ignoreCase !== "boolean" ||
        context === undefined)) return refused("Ask grep accepts bounded literal text, not regular expressions.");
    const fold = (str: string) => args.ignoreCase === true ? str.toLowerCase() : str;
    const needle = typeof query === "string" ? fold(query) : "";
    const output: string[] = [];
    let visited = 0, files = 0, partial = false, outputBytes = 0;
    function put(line: string) {
      const size = Buffer.byteLength(line, "utf8") + 1;
      if (outputBytes + size > byteLimit - Buffer.byteLength(omitted) || output.length >= limit) {
        partial = true; return false;
      }
      outputBytes += size; output.push(line); return true;
    }
    async function matchFile(path: string[], local: string[]): Promise<void> {
      if (!matches(glob!, local)) return;
      if (files >= maxGrepFiles) { partial = true; return; }
      files++;
      const result = await readProjectBytes(rootPath, path, MAX_PROJECT_PREVIEW_BYTES);
      if (signal?.aborted) return;
      if (result.status !== "ok") { if (path === base) partial = true; return; }
      const decoded = textPreview(result.bytes);
      if (decoded.status !== "ok") { if (path === base) partial = true; return; }
      const lines = decoded.text.split(/\r?\n/u);
      const seen = new Set<number>();
      for (let i = 0; i < lines.length && output.length < limit; i++) {
        if (!fold(lines[i]).includes(needle)) continue;
        for (let j = Math.max(0, i - context!); j <= Math.min(lines.length - 1, i + context!); j++) {
          if (seen.has(j)) continue;
          seen.add(j);
          const preview = lines[j].length > 360 ? `${lines[j].slice(0, 360)}…` : lines[j];
          if (!put(`${display(path)}:${j + 1}${j === i ? ":" : "-"} ${preview}`)) return;
        }
      }
      if (output.length >= limit) partial = true;
    }
    async function walk(directory: string[], local: string[]) {
      if (signal?.aborted) return;
      if (local.length >= maxDepth || visited >= maxWalk || output.length >= limit) { partial = true; return; }
      const list = await walkEntry(directory);
      if (!list) { partial = true; return; }
      if (list.truncated) partial = true;
      for (const item of list.entries) {
        if (signal?.aborted) return;
        if (++visited > maxWalk || output.length >= limit || outputBytes >= byteLimit - Buffer.byteLength(omitted) ||
            name === "grep" && files >= maxGrepFiles) { partial = true; return; }
        const path = [...directory, item.name], child = [...local, item.name];
        if (name === "find" && matches(glob!, child) && !put(display(path) + (item.type === "directory" ? "/" : ""))) return;
        if (item.type === "directory") await walk(path, child);
        else if (name === "grep") await matchFile(path, child);
      }
    }
    if (checked.stats.isDirectory()) await walk(base, []);
    else await matchFile(base, [base.at(-1)!]);
    if (signal?.aborted) return refused("Ask inspection was stopped.");
    return okay((output.join("\n") || "No visible project matches.") + (partial ? omitted : ""));
  }
  return {
    async run(name: AskProjectTool, args: unknown, signal?: AbortSignal): Promise<ReadResult> {
      if (signal?.aborted) return refused("Ask inspection was stopped.");
      if (!ASK_PROJECT_TOOLS.some(tool => tool === name) || !argsRecord(args) ||
          Object.keys(args).some(key => !allowedFields[name].includes(key))) return refused("Unsupported Ask inspection request.");
      try {
        if (!await rootUnchanged()) return refused(denied);
        const result = name === "read" ? await read(args, signal) : await scan(name, args, signal);
        if (signal?.aborted) return refused("Ask inspection was stopped.");
        return await rootUnchanged() ? result : refused(denied);
      } catch {
        // Never echo raw path/FS/provider errors as model data.
        return refused(denied);
      }
    },
  };
}

/** Real SDK tools; keeping the familiar names does not keep the unrestricted stock handlers. */
export async function createAskToolDefinitions(cwd: string, names: readonly string[], inspection: ProjectInspectionOptions): Promise<ToolDefinition[]> {
  const selected = ASK_PROJECT_TOOLS.filter(tool => names.includes(tool));
  if (!selected.length) return [];
  const scope = await createProjectInspection(cwd, inspection.skillFiles);
  const { Type } = await import("typebox");
  const optionalPath = Type.Optional(Type.String({ maxLength: maxPathText, description: "Project-relative path; defaults to the project root." }));
  const resultLimit = Type.Optional(Type.Integer({ minimum: 1, maximum: 256 }));
  const shape = { additionalProperties: false };
  const definitions = {
    read: {
      description: "Read a bounded UTF-8 project file by relative path, or a specific approved SKILL.md path supplied by Pi. Links and protected files are unavailable.",
      parameters: Type.Object({ path: Type.String({ minLength: 1, maxLength: maxPathText }), offset: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_PROJECT_PREVIEW_BYTES + 1 })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })) }, shape),
    },
    grep: {
      description: "Search literal text in UTF-8 project files. Use a project-relative path and optional local glob. Regular expressions are not used in Ask.",
      parameters: Type.Object({ pattern: Type.String({ minLength: 1, maxLength: 240 }), path: optionalPath,
        glob: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })), literal: Type.Optional(Type.Literal(true)),
        ignoreCase: Type.Optional(Type.Boolean()), context: Type.Optional(Type.Integer({ minimum: 0, maximum: 3 })), limit: resultLimit }, shape),
    },
    find: {
      description: "Find project paths by local glob (*, ?, **). No links or access outside the selected project.",
      parameters: Type.Object({ pattern: Type.String({ minLength: 1, maxLength: 200 }), path: optionalPath, limit: resultLimit }, shape),
    },
    ls: {
      description: "List entries in a project-relative directory. Links and protected entries are omitted.",
      parameters: Type.Object({ path: optionalPath, limit: resultLimit }, shape),
    },
  };
  return selected.map(name => ({
    ...definitions[name], name, label: name, promptSnippet: definitions[name].description, executionMode: "sequential" as const,
    async execute(_id: string, args: unknown, signal?: AbortSignal) {
      const result = await scope.run(name, args, signal);
      return { content: [{ type: "text" as const, text: result.text }], isError: result.isError, details: undefined };
    },
  }));
}
