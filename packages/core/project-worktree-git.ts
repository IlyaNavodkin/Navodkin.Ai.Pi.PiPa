import { mkdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { isProjectFileSegment, isProjectPathShape } from '../contracts/files';
import {
  ProjectGitUnavailable, projectGitDestinationEnvironment, readProjectGitHead, runProjectGit, withProjectGitObjects,
  type ProjectGitObjectReader,
} from './project-diff';
import { checkProjectPath, readProjectBytes } from './project-files';

const previewDeadlineMs = 8_000;
const copyDeadlineMs = 45_000;
const maxPackBytes = 64 * 1024 * 1024;
const maxTreeListBytes = 2 * 1024 * 1024;
const maxTreeBytes = 256 * 1024 * 1024;
const maxFileBytes = 16 * 1024 * 1024;
const maxTreeEntries = 12_000;
const maxCheckoutPath = 240;
const sha1 = /^[a-f0-9]{40}$/;
const localDosPath = /^[A-Za-z]:[\\/]/;

const messages = {
  stale: 'HEAD проекта изменился. Получите новый предпросмотр.',
  unsupported: 'Репозиторий, файлы коммита или расположение рабочей копии не поддерживаются.',
  git_unavailable: 'Не удалось найти Git для создания рабочей копии.',
  limit: 'Коммит превышает лимит рабочей копии.',
  cancelled: 'Создание рабочей копии отменено до записи в её папку.',
  failed: 'Не удалось подготовить рабочую копию.',
  unknown: 'Исход создания рабочей копии неизвестен. Проверьте папку в журнале.',
} as const;

export class ProjectWorktreeGitError extends Error {
  constructor(readonly reason: keyof typeof messages) { super(messages[reason]); }
}

function assertSupportedRoot(root: string) {
  if (process.platform !== 'win32' || process.arch !== 'x64' || !isAbsolute(root) || !localDosPath.test(root)) {
    throw new ProjectWorktreeGitError('unsupported');
  }
}

function isWithin(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === '' || !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
}

function knownFailure(error: unknown, lifetime: AbortSignal): ProjectWorktreeGitError {
  if (error instanceof ProjectWorktreeGitError) return error;
  if (lifetime.aborted) return new ProjectWorktreeGitError('cancelled');
  if (error instanceof ProjectGitUnavailable) {
    if (error.status === 'git_unavailable') return new ProjectWorktreeGitError('git_unavailable');
    if (error.status === 'changed') return new ProjectWorktreeGitError('stale');
    if (error.status === 'no_repository' || error.status === 'unsupported_repository') return new ProjectWorktreeGitError('unsupported');
  }
  return new ProjectWorktreeGitError('failed');
}

async function confirmedHead({ base, execute }: ProjectGitObjectReader): Promise<string> {
  if (!base || !sha1.test(base)) throw new ProjectWorktreeGitError('unsupported');
  const kind = await execute(['cat-file', '-t', base], 80);
  if (kind.code !== 0 || kind.truncated || kind.bytes.toString().trim() !== 'commit') {
    throw new ProjectWorktreeGitError('unsupported');
  }
  return base;
}

export async function previewProjectWorktreeHead(sourceRoot: string, lifetime: AbortSignal): Promise<string> {
  assertSupportedRoot(sourceRoot);
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(previewDeadlineMs)]);
  try {
    signal.throwIfAborted();
    return await withProjectGitObjects(sourceRoot, signal, async reader => {
      const expected = await confirmedHead(reader);
      if (await readProjectGitHead(sourceRoot) !== expected) throw new ProjectWorktreeGitError('stale');
      signal.throwIfAborted();
      return expected;
    });
  } catch (error) { throw knownFailure(error, lifetime); }
}

function safeTree(bytes: Uint8Array, destination: string, signal: AbortSignal): void {
  const entries = new TextDecoder('utf-8', { fatal: true }).decode(bytes).split('\0');
  if (entries.pop() !== '') throw new ProjectWorktreeGitError('unsupported');
  if (entries.length > maxTreeEntries) throw new ProjectWorktreeGitError('limit');
  const paths = new Set<string>();
  let total = 0;
  for (const entry of entries) {
    signal.throwIfAborted();
    const record = /^(040000|100644|100755) (tree|blob) [a-f0-9]{40} +(-|[0-9]+)\t(.+)$/s.exec(entry);
    if (!record) throw new ProjectWorktreeGitError('unsupported');
    const [, mode, kind, size, path] = record;
    const tree = mode === '040000';
    if (tree !== (kind === 'tree') || tree !== (size === '-')) throw new ProjectWorktreeGitError('unsupported');
    const parts = path.split('/');
    if (!isProjectPathShape(parts) || !parts.every(part => isProjectFileSegment(part) && !/^(?:\.git|\.?git~[0-9]+)$/i.test(part))) {
      throw new ProjectWorktreeGitError('unsupported');
    }
    if (join(destination, ...parts).length > maxCheckoutPath) throw new ProjectWorktreeGitError('limit');
    const key = path.normalize('NFC').toUpperCase();
    if (paths.has(key)) throw new ProjectWorktreeGitError('unsupported');
    paths.add(key);
    if (!tree) {
      const length = Number(size);
      total += length;
      if (!Number.isSafeInteger(length) || length > maxFileBytes || total > maxTreeBytes) throw new ProjectWorktreeGitError('limit');
    }
  }
}

async function checkDestination(sourceRoot: string, destination: string): Promise<string> {
  assertSupportedRoot(destination);
  if (isWithin(sourceRoot, destination) || isWithin(destination, sourceRoot)) throw new ProjectWorktreeGitError('unsupported');
  const parent = dirname(destination);
  const checked = await checkProjectPath(parent, []);
  if (checked.status !== 'ok' || !checked.stats.isDirectory() || !isProjectFileSegment(basename(destination))) {
    throw new ProjectWorktreeGitError('unsupported');
  }
  if ((await checkProjectPath(parent, [basename(destination)])).status !== 'not_found') throw new ProjectWorktreeGitError('failed');
  return parent;
}

export async function materializeProjectWorktree(sourceRoot: string, expectedHead: string, destination: string,
  lifetime: AbortSignal): Promise<void> {
  assertSupportedRoot(sourceRoot);
  if (!sha1.test(expectedHead)) throw new ProjectWorktreeGitError('unsupported');
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(copyDeadlineMs)]);
  let created = false;
  try {
    signal.throwIfAborted();
    const parent = await checkDestination(sourceRoot, destination);
    await withProjectGitObjects(sourceRoot, signal, async (reader, shadow) => {
      if (reader.base !== expectedHead) throw new ProjectWorktreeGitError('stale');
      await confirmedHead(reader);
      const entries = await reader.execute(['ls-tree', '-r', '-t', '-l', '-z', '--full-tree', expectedHead], maxTreeListBytes);
      if (entries.truncated) throw new ProjectWorktreeGitError('limit');
      if (entries.code !== 0) throw new ProjectWorktreeGitError('unsupported');
      try { safeTree(entries.bytes, destination, signal); }
      catch (error) {
        if (error instanceof TypeError && !signal.aborted) throw new ProjectWorktreeGitError('unsupported');
        throw error;
      }
      const pack = await reader.execute([
        'pack-objects', '--stdout', '--revs', '--quiet', '--threads=1', '--window-memory=32m',
      ], maxPackBytes, Buffer.from(expectedHead + '\n'));
      if (pack.truncated) throw new ProjectWorktreeGitError('limit');
      if (pack.code !== 0) throw new ProjectWorktreeGitError('failed');

      const template = join(shadow, 'empty-template');
      await mkdir(template);
      const env = projectGitDestinationEnvironment(shadow);
      if (await readProjectGitHead(sourceRoot) !== expectedHead) throw new ProjectWorktreeGitError('stale');
      signal.throwIfAborted();
      await mkdir(destination);
      created = true;
      const location = await checkProjectPath(destination, []);
      if (location.status !== 'ok' || !location.stats.isDirectory() || location.stats.ino === 0n) {
        throw new ProjectWorktreeGitError('unknown');
      }

      const flags = [
        '--git-dir=' + join(destination, '.git'), '--work-tree=' + destination,
        '-c', 'core.hooksPath=' + template, '-c', 'core.fsmonitor=false', '-c', 'core.autocrlf=false',
        '-c', 'core.protectNTFS=true', '-c', 'core.longpaths=true', '-c', 'core.attributesFile=' + join(shadow, 'empty-config'),
      ];
      const execute = async (args: string[], input?: Uint8Array) => {
        const current = await checkProjectPath(destination, []);
        if (current.status !== 'ok' || !current.stats.isDirectory() ||
            current.stats.dev !== location.stats.dev || current.stats.ino !== location.stats.ino) {
          throw new ProjectWorktreeGitError('unknown');
        }
        const result = await runProjectGit(reader.executable, destination, env, [...flags, ...args], 8192, signal, input);
        if (result.code !== 0 || result.truncated) throw new ProjectWorktreeGitError('unknown');
      };
      await execute(['init', '--quiet', '--object-format=sha1', '--template=' + template]);
      const metadata = await checkProjectPath(destination, ['.git']);
      if (metadata.status !== 'ok' || !metadata.stats.isDirectory()) throw new ProjectWorktreeGitError('unknown');
      await execute(['index-pack', '--strict', '--stdin'], pack.bytes);
      await execute(['checkout', '--quiet', '--detach', '--no-recurse-submodules', expectedHead]);
      const head = await readProjectBytes(destination, ['.git', 'HEAD'], 128);
      if (head.status !== 'ok' || Buffer.from(head.bytes).toString('utf8').trim() !== expectedHead) {
        throw new ProjectWorktreeGitError('unknown');
      }
      signal.throwIfAborted();
    }, parent);
  } catch (error) {
    if (created) throw new ProjectWorktreeGitError('unknown');
    throw knownFailure(error, lifetime);
  }
}
