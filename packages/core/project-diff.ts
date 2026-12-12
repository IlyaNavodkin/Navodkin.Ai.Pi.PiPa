import { spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, opendir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { isProjectFileSegment, isProjectPathShape } from '../contracts/files';
import { MAX_PROJECT_DIFF_BYTES, type ProjectDiffIssue, type ProjectDiffMode, type ProjectDiffResult } from '../contracts/project-diff';
import { MAX_PROJECT_PREVIEW_BYTES } from '../contracts/files';
import { isRevertPath } from '../contracts/project-revert';
import { checkProjectPath, readProjectBytes } from './project-files';

const METADATA_LIMIT = 12 * 1024 * 1024;
const PATH_LIST_LIMIT = 512 * 1024;
const REPOSITORY_ENTRY_LIMIT = 12_000;
const TIMEOUT_MS = 8_000;
const oidPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

class DiffUnavailable extends Error {
  constructor(readonly status: ProjectDiffIssue) { super(status); }
}

export { DiffUnavailable as ProjectGitUnavailable };

function isWithin(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === '' || !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
}

async function findGit(projectRoot: string): Promise<string> {
  const executableName = process.platform === 'win32' ? 'git.exe' : 'git';
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(directory) || isWithin(projectRoot, directory)) continue;
    try {
      const executable = await realpath(join(directory, executableName));
      if (!isWithin(projectRoot, executable) && (await lstat(executable)).isFile()) return executable;
    } catch { /* Continue through the absolute PATH entries. */ }
  }
  throw new DiffUnavailable('git_unavailable');
}

interface GitOutput { code: number | null; bytes: Buffer; truncated: boolean }

function runGit(executable: string, cwd: string, env: NodeJS.ProcessEnv, args: string[], limit: number, signal: AbortSignal,
  input?: Uint8Array): Promise<GitOutput> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ['--no-pager', '--no-optional-locks', '--no-lazy-fetch', ...args], {
      cwd, env, shell: false, windowsHide: true, signal, killSignal: 'SIGKILL', stdio: ['pipe', 'pipe', 'pipe'],
    });
    const output: Buffer[] = [];
    let length = 0;
    let errors = 0;
    let truncated = false;
    let failure: Error | undefined;
    child.stdout.on('data', (chunk: Buffer) => {
      const keep = Math.min(chunk.length, limit - length);
      if (keep > 0) output.push(chunk.subarray(0, keep));
      length += keep;
      if (keep < chunk.length) {
        truncated = true;
        child.kill('SIGKILL');
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      errors += chunk.length;
      if (errors > 32 * 1024) {
        failure = new DiffUnavailable('error');
        child.kill('SIGKILL');
      }
    });
    child.once('error', error => { failure = error; });
    child.once('close', code => {
      if (failure) reject(failure);
      else resolve({ code, bytes: Buffer.concat(output, length), truncated });
    });
    // Git can reject the command and close its input before the buffer is written.
    child.stdin.on('error', () => undefined);
    child.stdin.end(input);
  });
}

export { runGit as runProjectGit };

function gitEnvironment(shadow: string, objectDirectory: string | undefined, privateTemp = false): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(shadow, 'empty-config'), GIT_ATTR_NOSYSTEM: '1',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0',
    ...(objectDirectory ? { GIT_OBJECT_DIRECTORY: objectDirectory } : {}), LC_ALL: 'C', LANG: 'C',
  };
  for (const key of ['SystemRoot', 'SystemDrive', 'WINDIR', 'TEMP', 'TMP']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  if (privateTemp) Object.assign(env, { TEMP: shadow, TMP: shadow, TMPDIR: shadow });
  return env;
}

export function projectGitDestinationEnvironment(shadow: string): NodeJS.ProcessEnv {
  return gitEnvironment(shadow, undefined, true);
}

function utf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

async function readMetadata(root: string, path: string[], limit: number): Promise<Uint8Array | undefined> {
  const result = await readProjectBytes(root, ['.git', ...path], limit);
  if (result.status === 'ok') return result.bytes;
  if (result.status === 'not_found') return undefined;
  throw new DiffUnavailable(result.status === 'changed' ? 'changed' : 'unsupported_repository');
}

async function baseRevision(root: string): Promise<string | undefined> {
  const headBytes = await readMetadata(root, ['HEAD'], 4096);
  if (!headBytes) throw new DiffUnavailable('unsupported_repository');
  const head = utf8(headBytes).trimEnd();
  if (oidPattern.test(head)) return head;
  if (!head.startsWith('ref: refs/')) throw new DiffUnavailable('unsupported_repository');
  const ref = head.slice('ref: '.length);
  const segments = ref.split('/');
  if (!isProjectPathShape(segments) || !segments.every(isProjectFileSegment)) {
    throw new DiffUnavailable('unsupported_repository');
  }
  const loose = await readMetadata(root, segments, 4096);
  if (loose) {
    const oid = utf8(loose).trimEnd();
    if (!oidPattern.test(oid)) throw new DiffUnavailable('unsupported_repository');
    return oid;
  }
  const packed = await readMetadata(root, ['packed-refs'], METADATA_LIMIT);
  if (packed) {
    const record = utf8(packed).split('\n').find(line => line.endsWith(' ' + ref));
    if (record) {
      const oid = record.slice(0, record.indexOf(' '));
      if (!oidPattern.test(oid)) throw new DiffUnavailable('unsupported_repository');
      return oid;
    }
  }
  return undefined;
}

export { baseRevision as readProjectGitHead };

async function verifyObjectDirectory(root: string, signal: AbortSignal): Promise<string> {
  const source = await checkProjectPath(root, ['.git', 'objects']);
  if (source.status !== 'ok' || !source.stats.isDirectory()) throw new DiffUnavailable('unsupported_repository');
  const directories = await opendir(source.path);
  let count = 0;
  for await (const directory of directories) {
    signal.throwIfAborted();
    if (++count > REPOSITORY_ENTRY_LIMIT) throw new DiffUnavailable('unsupported_repository');
    const objectKind = directory.name.toLowerCase();
    if (!/^(?:[a-f0-9]{2}|pack|info)$/.test(objectKind)) continue;
    const current = await checkProjectPath(root, ['.git', 'objects', directory.name]);
    if (current.status !== 'ok' || !current.stats.isDirectory()) throw new DiffUnavailable('unsupported_repository');
    const objects = await opendir(current.path);
    for await (const entry of objects) {
      signal.throwIfAborted();
      if (++count > REPOSITORY_ENTRY_LIMIT) throw new DiffUnavailable('unsupported_repository');
      if (entry.isSymbolicLink() || /^(?:http-)?alternates$|\.promisor$/i.test(entry.name)) {
        throw new DiffUnavailable('unsupported_repository');
      }
      if (objectKind === 'info') continue;
      const stats = await lstat(join(current.path, entry.name));
      if (!stats.isFile() || stats.nlink !== 1) throw new DiffUnavailable('unsupported_repository');
    }
  }
  return source.path;
}

async function verifyTrackedPaths(root: string, output: GitOutput, signal: AbortSignal): Promise<void> {
  if (output.code !== 0 || output.truncated) throw new DiffUnavailable('unsupported_repository');
  const paths = utf8(output.bytes).split('\0');
  if (paths.pop() !== '' || paths.length > REPOSITORY_ENTRY_LIMIT) throw new DiffUnavailable('unsupported_repository');
  for (const path of paths) {
    signal.throwIfAborted();
    const segments = path.split('/');
    if (segments[0]?.toLowerCase() === '.git' || !isProjectPathShape(segments) || !segments.every(isProjectFileSegment)) {
      throw new DiffUnavailable('unsupported_repository');
    }
    const checked = await checkProjectPath(root, segments);
    if (checked.status === 'not_found' || checked.status === 'not_directory') continue;
    if (checked.status !== 'ok' || !(checked.stats.isDirectory() || checked.stats.isFile() && checked.stats.nlink === 1n)) {
      throw new DiffUnavailable('unsupported_repository');
    }
  }
}

type ProjectPath = Awaited<ReturnType<typeof checkProjectPath>>;

function samePathVersion(before: ProjectPath, after: ProjectPath): boolean {
  if (before.status !== 'ok' || after.status !== 'ok') return before.status === 'not_found' && after.status === 'not_found';
  return before.stats.dev === after.stats.dev && before.stats.ino === after.stats.ino &&
    before.stats.size === after.stats.size && before.stats.mtimeNs === after.stats.mtimeNs &&
    before.stats.ctimeNs === after.stats.ctimeNs && before.stats.nlink === after.stats.nlink;
}

async function prepareGitShadow(root: string, mode: ProjectDiffMode | 'objects', shadow: string, signal: AbortSignal) {
  const metadata = await checkProjectPath(root, ['.git']);
  if (metadata.status === 'not_found') throw new DiffUnavailable('no_repository');
  if (metadata.status !== 'ok' || !metadata.stats.isDirectory()) throw new DiffUnavailable('unsupported_repository');
  if ((await checkProjectPath(root, ['.git', 'commondir'])).status !== 'not_found') {
    throw new DiffUnavailable('unsupported_repository');
  }
  const executable = await findGit(root);
  const objects = await verifyObjectDirectory(root, signal);
  const indexBefore = mode === 'objects' ? undefined : await checkProjectPath(root, ['.git', 'index']);
  const originalIndex = indexBefore ? await readMetadata(root, ['index'], METADATA_LIMIT) : undefined;
  const base = await baseRevision(root);
  const config = base?.length === 64 ? '[core]\nrepositoryFormatVersion = 1\n[extensions]\nobjectFormat = sha256\n' : '';
  await Promise.all([
    mkdir(join(shadow, 'refs')),
    writeFile(join(shadow, 'config'), config),
    writeFile(join(shadow, 'empty-config'), ''),
    writeFile(join(shadow, 'HEAD'), base ? base + '\n' : 'ref: refs/heads/unborn\n'),
    ...(originalIndex ? [writeFile(join(shadow, 'index'), originalIndex)] : []),
  ]);
  const env = gitEnvironment(shadow, objects, mode === 'objects');
  const prefix = [
    '--git-dir=' + shadow, '--work-tree=' + (mode === 'unstaged' ? root : shadow),
    '-c', 'core.fsmonitor=false', '-c', 'core.commitGraph=false', '-c', 'core.multiPackIndex=false',
    '-c', 'core.attributesFile=' + join(shadow, 'empty-config'), '-c', 'diff.autoRefreshIndex=false',
    ...(process.platform === 'win32' ? ['-c', 'core.fileMode=false', '-c', 'core.autocrlf=input'] : []),
  ];
  const execute = (args: string[], limit: number, input?: Uint8Array) => runGit(executable, shadow, env, [...prefix, ...args], limit, signal, input);
  const sameIndex = async () => indexBefore !== undefined && samePathVersion(indexBefore, await checkProjectPath(root, ['.git', 'index']));
  return { execute, sameIndex, base, executable };
}

async function gitDiff(root: string, mode: ProjectDiffMode, shadow: string, signal: AbortSignal): Promise<ProjectDiffResult> {
  const { execute, sameIndex, base } = await prepareGitShadow(root, mode, shadow, signal);
  if (mode === 'unstaged') {
    const paths = await execute(['ls-files', '--cached', '--deduplicate', '-z'], PATH_LIST_LIMIT);
    await verifyTrackedPaths(root, paths, signal);
  }
  const options = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--no-renames',
    '--src-prefix=a/', '--dst-prefix=b/', ...(mode === 'staged' ? ['--cached'] : []), '--'];
  const result = await execute(options, MAX_PROJECT_DIFF_BYTES);
  if (!result.truncated && result.code !== 0) throw new DiffUnavailable('error');
  if (!await sameIndex() || mode === 'staged' && base !== await baseRevision(root)) throw new DiffUnavailable('changed');
  signal.throwIfAborted();
  const boundary = result.truncated ? result.bytes.lastIndexOf(0x0a) + 1 : result.bytes.length;
  const text = new TextDecoder().decode(result.bytes.subarray(0, boundary));
  return { kind: 'git_diff', status: 'ok', text, truncated: result.truncated };
}

async function withShadow<T>(run: (shadow: string) => Promise<T>, options?: { parent: string; prefix: string }): Promise<T> {
  const temporary = options?.parent ?? await realpath(tmpdir());
  const prefix = options?.prefix ?? 'pipa-git-diff-';
  const shadow = await mkdtemp(join(temporary, prefix));
  try {
    return await run(shadow);
  } finally {
    const actual = await realpath(shadow);
    if (dirname(actual) === temporary && basename(actual).startsWith(prefix)) {
      await rm(actual, { recursive: true, force: true, maxRetries: 2 });
    }
  }
}

export type ProjectGitObjectReader = Omit<Awaited<ReturnType<typeof prepareGitShadow>>, 'sameIndex'>;

export async function withProjectGitObjects<T>(root: string, signal: AbortSignal,
  read: (reader: ProjectGitObjectReader, shadow: string) => Promise<T>, shadowParent?: string): Promise<T> {
  const temporary = await realpath(shadowParent ?? tmpdir());
  if (!isAbsolute(root) || isWithin(root, temporary)) throw new DiffUnavailable('unsupported_repository');
  return withShadow(async shadow => read(await prepareGitShadow(root, 'objects', shadow, signal), shadow),
    { parent: temporary, prefix: 'pipa-git-objects-' });
}

export async function readProjectDiff(root: string, mode: ProjectDiffMode, lifetime: AbortSignal): Promise<ProjectDiffResult> {
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(TIMEOUT_MS)]);
  try { return await withShadow(shadow => gitDiff(root, mode, shadow, signal)); }
  catch (failure) {
    const status = signal.aborted ? 'timeout' : failure instanceof DiffUnavailable ? failure.status : 'error';
    return { kind: 'git_diff', status };
  }
}

type ProjectIndexBlob =
  | { status: 'ok'; oid: string; bytes: Buffer; patch?: string; sameIndex: () => Promise<boolean> }
  | { status: 'unsupported' | 'changed' | 'failed' };

export async function readProjectIndexBlob(
  root: string, segments: string[], lifetime: AbortSignal, working?: Uint8Array,
): Promise<ProjectIndexBlob> {
  if (!isRevertPath(segments)) return { status: 'unsupported' };
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(TIMEOUT_MS)]);
  try {
    return await withShadow(async shadow => {
      const { execute, sameIndex } = await prepareGitShadow(root, 'staged', shadow, signal);
      const path = segments.join('/');
      const entries = await execute(['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', path], 8192);
      if (entries.code !== 0 || entries.truncated) return { status: 'unsupported' };
      const record = /^100(?:644|755) ([a-f0-9]{40}|[a-f0-9]{64}) 0\t([^\0]+)\0$/.exec(utf8(entries.bytes));
      if (!record || record[2] !== path) return { status: 'unsupported' };
      const [, oid] = record;
      const blob = await execute(['cat-file', 'blob', oid], MAX_PROJECT_PREVIEW_BYTES);
      if (blob.truncated) return { status: 'unsupported' };
      if (blob.code !== 0) return { status: 'failed' };
      let patch: string | undefined;
      if (working && !blob.bytes.equals(working)) {
        await Promise.all([writeFile(join(shadow, 'working'), working), writeFile(join(shadow, 'index-version'), blob.bytes)]);
        const diff = await execute([
          '-c', 'core.autocrlf=false', 'diff', '--no-index', '--text', '--no-color', '--no-ext-diff', '--no-textconv',
          '--', 'working', 'index-version',
        ], MAX_PROJECT_DIFF_BYTES);
        if (diff.truncated) return { status: 'unsupported' };
        if (diff.code !== 1) return { status: 'failed' };
        patch = new TextDecoder().decode(diff.bytes);
      }
      if (!await sameIndex()) return { status: 'changed' };
      signal.throwIfAborted();
      return { status: 'ok', oid, bytes: blob.bytes, patch, sameIndex };
    });
  } catch (failure) {
    if (failure instanceof DiffUnavailable && failure.status === 'changed') return { status: 'changed' };
    if (failure instanceof DiffUnavailable && ['no_repository', 'unsupported_repository', 'git_unavailable'].includes(failure.status)) {
      return { status: 'unsupported' };
    }
    return { status: 'failed' };
  }
}
