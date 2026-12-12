import { constants, type BigIntStats } from "node:fs";
import { access, lstat, mkdir, open, realpath, type FileHandle } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type * as Pi from "@earendil-works/pi-coding-agent" with { "resolution-mode": "import" };
import { isProjectFileSegment, isProjectPathShape } from "../../contracts/files.js";
import { isRewindFileName, MAX_REWIND_FILE_BYTES } from '../../contracts/chat-rewind.js';
import { observingMutation,recordMutation,revision } from './rewind-evidence.js';
import { textPreview } from '../../core/project-files.js';

const isWindows = process.platform === "win32";
const localDrivePath = /^[a-z]:\\/i;
const drivePrefix = /^[a-z]:/i;
// Pi 1.9 normalizes these spaces before resolving a tool path.
const normalizedByPi = /[\u00a0\u2000-\u200a\u202f\u205f\u3000]/;
const fileLimit = 8 * 1024 * 1024;
const protectedMessage = "The path is outside the project or uses a protected path, link, or file type.";
const changedMessage = "The project path or file changed during the operation.";
const noFollow = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

export class ProjectFileMutationUnknownError extends Error {
  constructor(cause: unknown) {
    super("The file operation outcome is unknown. Inspect the project before retrying.", { cause });
    this.name = "ProjectFileMutationUnknownError";
  }
}

interface CheckedPath {
  path: string;
  lineage: BigIntStats[];
  missing: string[];
}

interface FileEffect {
  status: "unchanged" | "parents_created" | "unconfirmed";
}

type ProjectWriteTools = {
  edit: ReturnType<typeof Pi.createEditToolDefinition>;
  write: ReturnType<typeof Pi.createWriteToolDefinition>;
};

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function validSegment(segment: string): boolean {
  return isProjectFileSegment(segment) && segment.toLowerCase() !== ".git" && !normalizedByPi.test(segment);
}

function sameIdentity(first: BigIntStats, second: BigIntStats | undefined): boolean {
  return first.ino !== 0n && first.ino === second?.ino && first.dev === second.dev;
}

function sameLineage(first: CheckedPath, second: CheckedPath): boolean {
  return first.lineage.every((entry, index) => sameIdentity(entry, second.lineage[index]));
}

function sameRevision(first: BigIntStats, second: BigIntStats | undefined): boolean {
  return !!second && sameIdentity(first, second) && first.nlink === second.nlink &&
    first.size === second.size && first.mtimeNs === second.mtimeNs && first.ctimeNs === second.ctimeNs;
}

function regularFile(stats: BigIntStats): boolean {
  return stats.isFile() && stats.ino !== 0n && stats.nlink === 1n;
}

function requireFile(target: CheckedPath): BigIntStats {
  if (target.missing.length) throw new Error("The project file does not exist.");
  const stats = target.lineage.at(-1)!;
  if (!regularFile(stats)) throw new Error(protectedMessage);
  return stats;
}

class ProjectWriteScope {
  constructor(readonly root: string, private readonly rootIdentity: BigIntStats) {}

  static async create(cwd: string): Promise<ProjectWriteScope> {
    if (!isAbsolute(cwd) || (isWindows && !localDrivePath.test(cwd.replaceAll("/", "\\")))) {
      throw new Error(protectedMessage);
    }
    const root = resolve(cwd);
    const stats = await lstat(root, { bigint: true });
    if (!stats.isDirectory() || stats.ino === 0n || relative(root, await realpath(root)) !== "" ||
        root.split(sep).some(segment => segment.toLowerCase() === ".git") || normalizedByPi.test(root)) {
      throw new Error(protectedMessage);
    }
    return new ProjectWriteScope(root, stats);
  }

  segments(input: string): string[] {
    const path = isWindows ? input.replaceAll("/", "\\") : input;
    if (!path || path.split(sep).includes("..") ||
        (isWindows && (path.startsWith("\\") || drivePrefix.test(path) && !localDrivePath.test(path)))) {
      throw new Error(protectedMessage);
    }
    const segments = relative(this.root, resolve(this.root, path)).split(sep);
    if (!isProjectPathShape(segments) || !segments.every(validSegment)) throw new Error(protectedMessage);
    return segments;
  }

  async inspect(segments: string[]): Promise<CheckedPath> {
    const root = await lstat(this.root, { bigint: true });
    if (!root.isDirectory() || !sameIdentity(this.rootIdentity, root) ||
        relative(this.root, await realpath(this.root)) !== "") {
      throw new Error(changedMessage);
    }
    const path = join(this.root, ...segments);
    const lineage = [root];
    let candidate = this.root;
    for (const [index, segment] of segments.entries()) {
      candidate = join(candidate, segment);
      let stats: BigIntStats;
      try {
        stats = await lstat(candidate, { bigint: true });
      } catch (error) {
        if (isMissing(error)) return { path, lineage, missing: segments.slice(index) };
        throw error;
      }
      if (stats.ino === 0n || stats.isSymbolicLink() || relative(candidate, await realpath(candidate)) !== "" ||
          (index < segments.length - 1 && !stats.isDirectory())) {
        throw new Error(protectedMessage);
      }
      lineage.push(stats);
    }
    return { path, lineage, missing: [] };
  }

  async ensureParents(segments: string[], signal: AbortSignal | undefined, effect: FileEffect): Promise<CheckedPath> {
    let parent = await this.inspect(segments);
    while (parent.missing.length) {
      const depth = segments.length - parent.missing.length;
      const next = join(this.root, ...segments.slice(0, depth + 1));
      signal?.throwIfAborted();
      let created = false;
      try {
        await mkdir(next);
        created = true;
        effect.status = "unconfirmed";
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      }
      const current = await this.inspect(segments);
      if (current.missing.length >= parent.missing.length || !sameLineage(parent, current)) {
        throw new Error(changedMessage);
      }
      if (created) effect.status = "parents_created";
      parent = current;
    }
    if (!parent.lineage.at(-1)?.isDirectory()) throw new Error(protectedMessage);
    return parent;
  }
}

async function verifyOpened(scope: ProjectWriteScope, segments: string[], before: CheckedPath, file: FileHandle): Promise<BigIntStats> {
  const current = await scope.inspect(segments);
  const actual = await file.stat({ bigint: true });
  if (!sameLineage(before, current) || !regularFile(actual) || !sameRevision(actual, requireFile(current))) {
    throw new Error(changedMessage);
  }
  return actual;
}

async function readFileForEdit(scope: ProjectWriteScope, segments: string[], version: CheckedPath): Promise<Buffer> {
  const original = requireFile(version);
  if (original.size > fileLimit) throw new Error("The project file exceeds the 8 MiB edit limit.");
  const file = await open(version.path, constants.O_RDONLY | noFollow);
  try {
    const actual = await verifyOpened(scope, segments, version, file);
    if (!sameRevision(original, actual)) throw new Error(changedMessage);
    const buffer = Buffer.alloc(Number(actual.size) + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== Number(actual.size) || !sameRevision(actual, await verifyOpened(scope, segments, version, file))) {
      throw new Error(changedMessage);
    }
    const contents = buffer.subarray(0, length);
    if (contents.includes(0)) throw new Error("The edit tool requires a UTF-8 text file.");
    try { new TextDecoder("utf-8", { fatal: true }).decode(contents); }
    catch { throw new Error("The edit tool requires a UTF-8 text file."); }
    return contents;
  } finally {
    await file.close();
  }
}

async function readExact(file:FileHandle,size:number):Promise<Buffer>{
  const bytes=Buffer.alloc(size+1);
  let length=0;
  while(length<bytes.length){
    const result=await file.read(bytes,length,bytes.length-length,length);
    if(!result.bytesRead)break;
    length+=result.bytesRead;
  }
  if(length!==size)throw Error(changedMessage);
  return bytes.subarray(0,length);
}

async function writeProjectFile(scope: ProjectWriteScope, segments: string[], content: string,
  signal: AbortSignal | undefined, effect: FileEffect, callId: string, editVersion?: CheckedPath): Promise<void> {
  if (Buffer.byteLength(content) > fileLimit) throw new Error("The content exceeds the 8 MiB project write limit.");
  const bytes = Buffer.from(content, "utf8");
  const parent = editVersion ? undefined : await scope.ensureParents(segments.slice(0, -1), signal, effect);
  const before = await scope.inspect(segments);
  if (parent && !sameLineage(parent, before)) throw new Error(changedMessage);
  const original = before.missing.length === 0 ? requireFile(before) : undefined;
  if (editVersion && (!sameLineage(editVersion, before) || !sameRevision(requireFile(editVersion), original))) {
    throw new Error(changedMessage);
  }
  if (!original && before.missing.length !== 1) throw new Error(changedMessage);
  signal?.throwIfAborted();
  const mode = original ? constants.O_RDWR : constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL;
  const file = await open(before.path, mode | noFollow, 0o666);
  if (!original) effect.status = "unconfirmed";
  try {
    const actual = await verifyOpened(scope, segments, before, file);
    if (original && !sameRevision(original, actual)) throw new Error(changedMessage);
    const tracked=observingMutation(callId);
    let previous:Buffer|undefined;
    if(tracked&&original&&segments.length===1&&isRewindFileName(segments[0])&&actual.size<=MAX_REWIND_FILE_BYTES&&
      bytes.length<=MAX_REWIND_FILE_BYTES&&(actual.mode&0o7000n)===0n&&textPreview(bytes).status==='ok'){
      previous=await readExact(file, Number(actual.size));
      if(textPreview(previous).status!=='ok')previous=undefined;
      if(!sameRevision(actual,await verifyOpened(scope,segments,before,file)))throw Error(changedMessage);
    }
    signal?.throwIfAborted();
    effect.status = "unconfirmed";
    await file.writeFile(bytes);
    await file.truncate(bytes.length);
    await file.sync();
    const saved = await verifyOpened(scope, segments, before, file);
    if (saved.size !== BigInt(bytes.length)) throw new Error(changedMessage);
    if(tracked){
      if(previous){
        const verified=await readExact(file,bytes.length);
        if(!verified.equals(bytes)||!sameRevision(saved,await verifyOpened(scope,segments,before,file)))throw Error(changedMessage);
        recordMutation(callId,{kind:'file',name:segments[0],before:revision(actual,previous),after:revision(saved,verified),previous:previous.toString('base64')});
      }else recordMutation(callId,{kind:'incomplete'});
    }
  } finally {
    await file.close();
  }
}

async function observeEffect<T>(effect: FileEffect, operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (effect.status === "unconfirmed") throw new ProjectFileMutationUnknownError(error);
    if (effect.status === "parents_created") {
      throw new Error("Created parent directories, but did not write the file.", { cause: error });
    }
    throw error;
  }
}

export async function createProjectWriteTools(cwd: string): Promise<ProjectWriteTools> {
  const scope = await ProjectWriteScope.create(cwd);
  const { createEditToolDefinition, createWriteToolDefinition } = await import("@earendil-works/pi-coding-agent");
  const editDefinition = createEditToolDefinition(scope.root);
  const writeDefinition = createWriteToolDefinition(scope.root);
  const projectOnly = "Use a relative path or a full path inside this project.";
  return {
    edit: {
      ...editDefinition,
      description: `${editDefinition.description} ${projectOnly}`,
      async execute(id, args, signal, onUpdate, context) {
        const segments = scope.segments(args.path);
        const effect: FileEffect = { status: "unchanged" };
        let version: CheckedPath | undefined;
        const edit = createEditToolDefinition(scope.root, { operations: {
          async access() {
            signal?.throwIfAborted();
            const existing = await scope.inspect(segments);
            requireFile(existing);
            await access(existing.path, constants.R_OK | constants.W_OK);
          },
          async readFile() {
            signal?.throwIfAborted();
            version = await scope.inspect(segments);
            return readFileForEdit(scope, segments, version);
          },
          async writeFile(_path, content) {
            if (!version) throw new Error(changedMessage);
            await writeProjectFile(scope, segments, content, signal, effect, id, version);
          },
        } });
        // The operation callbacks check cancellation before effects. Once the write settles, keep its real outcome.
        return observeEffect(effect, () => edit.execute(id, { ...args, path: join(scope.root, ...segments) },
          undefined, onUpdate, context));
      },
    },
    write: {
      ...writeDefinition,
      description: `${writeDefinition.description} ${projectOnly}`,
      async execute(id, args, signal, onUpdate, context) {
        const segments = scope.segments(args.path);
        const effect: FileEffect = { status: "unchanged" };
        const write = createWriteToolDefinition(scope.root, { operations: {
          async mkdir() { /* Parent creation is part of the checked write operation. */ },
          async writeFile(_path, content) {
            await writeProjectFile(scope, segments, content, signal, effect, id);
          },
        } });
        return observeEffect(effect, () => write.execute(id, { ...args, path: join(scope.root, ...segments) },
          undefined, onUpdate, context));
      },
    },
  };
}
