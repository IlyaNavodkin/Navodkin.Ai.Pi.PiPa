import { constants, type BigIntStats, type Dirent } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import {
  projectMediaType, MAX_MEDIA_BYTES, type ProjectMediaResult,
  isProjectFileSegment, isProjectPathShape, MAX_PROJECT_DIRECTORY_ENTRIES, MAX_PROJECT_PREVIEW_BYTES,
  type FileSuggestions, type ProjectDirectoryResult, type ProjectFileEntry, type ProjectFileIssue, type ProjectFileResult,
} from '../contracts/files';

type PathCheck = { status: ProjectFileIssue } | {
  status: 'ok';
  path: string;
  stats: BigIntStats;
  lineage: BigIntStats[];
};

function accessIssue(failure: unknown): ProjectFileIssue {
  const code = failure instanceof Error && 'code' in failure ? failure.code : undefined;
  switch (code) {
    case 'ENOENT': return 'not_found';
    case 'ENOTDIR': return 'not_directory';
    case 'ELOOP': return 'blocked';
    default: return 'unreadable';
  }
}

export async function checkProjectPath(root: string, segments: string[]): Promise<PathCheck> {
  if (!isAbsolute(root) || !isProjectPathShape(segments) || !segments.every(isProjectFileSegment)) {
    return { status: 'invalid_path' };
  }
  try {
    let path = root;
    let stats = await lstat(path, { bigint: true });
    const lineage = [stats];
    if (stats.isSymbolicLink() || relative(root, await realpath(root)) !== '') return { status: 'blocked' };
    for (const segment of segments) {
      if (!stats.isDirectory()) return { status: 'not_directory' };
      path = join(path, segment);
      stats = await lstat(path, { bigint: true });
      if (stats.isSymbolicLink() || relative(path, await realpath(path)) !== '') return { status: 'blocked' };
      lineage.push(stats);
    }
    return { status: 'ok', path, stats, lineage };
  } catch (failure) {
    return { status: accessIssue(failure) };
  }
}

function sameIdentity(first: BigIntStats, second: BigIntStats): boolean {
  return first.ino !== 0n && first.ino === second.ino && first.dev === second.dev;
}

function sameRevision(first: BigIntStats, second: BigIntStats): boolean {
  return sameIdentity(first, second) && first.size === second.size && first.nlink === second.nlink &&
    first.mtimeNs === second.mtimeNs && first.ctimeNs === second.ctimeNs;
}

async function checkUnchanged(root: string, segments: string[], initial: Extract<PathCheck, { status: 'ok' }>): Promise<boolean> {
  const current = await checkProjectPath(root, segments);
  return current.status === 'ok' && sameRevision(initial.stats, current.stats) &&
    initial.lineage.every((stats, index) => sameIdentity(stats, current.lineage[index]));
}

function pathEntry(name: string, stats: BigIntStats): ProjectFileEntry {
  if (stats.isDirectory()) return { name, type: 'directory' };
  if (stats.isFile() && stats.nlink === 1n) return { name, type: 'file' };
  return { name, type: 'blocked' };
}

function compareEntries(first: ProjectFileEntry, second: ProjectFileEntry): number {
  return Number(second.type === 'directory') - Number(first.type === 'directory') ||
    first.name.localeCompare(second.name, 'ru', { numeric: true }) || first.name.localeCompare(second.name, 'ru');
}

export async function listProjectFiles(root: string, segments: string[]): Promise<ProjectDirectoryResult> {
  const checked = await checkProjectPath(root, segments);
  if (checked.status !== 'ok') return { kind: 'directory', status: checked.status };
  if (!checked.stats.isDirectory()) return { kind: 'directory', status: 'not_directory' };

  try {
    const directory = await opendir(checked.path);
    const entries: ProjectFileEntry[] = [];
    let entry: Dirent | null;
    try {
      if (!await checkUnchanged(root, segments, checked)) return { kind: 'directory', status: 'changed' };
      entry = await directory.read();
      while (entry && entries.length < MAX_PROJECT_DIRECTORY_ENTRIES) {
        if (isProjectFileSegment(entry.name) && isProjectPathShape([...segments, entry.name])) {
          const stats = await lstat(join(checked.path, entry.name), { bigint: true });
          entries.push(pathEntry(entry.name, stats));
        } else {
          entries.push({ name: entry.name, type: 'blocked' });
        }
        entry = await directory.read();
      }
    } finally {
      await directory.close();
    }
    if (!await checkUnchanged(root, segments, checked)) return { kind: 'directory', status: 'changed' };
    return { kind: 'directory', status: 'ok', entries: entries.sort(compareEntries), truncated: entry !== null };
  } catch (failure) {
    const status = await checkUnchanged(root, segments, checked) ? accessIssue(failure) : 'changed';
    return { kind: 'directory', status };
  }
}

const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

// Only names cross IPC during completion. Selecting a file still goes through readProjectFile.
export async function suggestProjectFiles(root: string, query: string): Promise<FileSuggestions> {
  const result: FileSuggestions = {kind:'file_suggestions', matches:[], truncated:false};
  const base = query.replaceAll('\\','/').split('/');
  const needle = base.pop()!.normalize('NFC').toLowerCase();
  const pending = [base];
  let remaining = 2048;
  for (let i=0; i<pending.length; i++) {
    if (i>=48 || remaining<=0) { result.truncated=true; break; }
    const segments = pending[i];
    const checked = await checkProjectPath(root,segments);
    if (checked.status !== 'ok' || !checked.stats.isDirectory()) {
      if (!i) result.issue = checked.status==='ok'?'not_directory':checked.status;
      continue;
    }
    const found: FileSuggestions['matches'] = [];
    const children: string[][] = [];
    try {
      const directory = await opendir(checked.path);
      try {
        if (!await checkUnchanged(root,segments,checked)) { if (!i) result.issue='changed'; continue; }
        while (remaining>0) {
          const entry = await directory.read();
          if (!entry) break;
          remaining--;
          const path = [...segments,entry.name];
          if (!isProjectFileSegment(entry.name) || !isProjectPathShape(path) || entry.isSymbolicLink()) continue;
          const folder = entry.isDirectory();
          if (folder && needle && !entry.name.startsWith('.') && !['node_modules','dist','target'].includes(entry.name)) children.push(path);
          if ((!folder && !entry.isFile()) || !entry.name.normalize('NFC').toLowerCase().includes(needle)) continue;
          found.push({segments:path,directory:folder});
        }
      } finally { await directory.close(); }
      if (!await checkUnchanged(root,segments,checked)) { if (!i) result.issue='changed'; continue; }
      result.matches.push(...found);
      pending.push(...children);
      if (!remaining) result.truncated=true;
    } catch (error) { if (!i) result.issue=accessIssue(error); }
  }
  const score = (item: FileSuggestions['matches'][number]) =>
    Number(!item.segments.at(-1)!.normalize('NFC').toLowerCase().startsWith(needle))*100 + item.segments.length;
  result.matches.sort((a,b)=>score(a)-score(b)||a.segments.join('/').localeCompare(b.segments.join('/'),'ru',{numeric:true}));
  if(result.matches.length>40){result.matches.length=40;result.truncated=true;}
  return result;
}

export function textPreview(bytes: Uint8Array): ProjectFileResult {
  const utf16Bom = (bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff);
  if (utf16Bom) return { kind: 'file', status: 'invalid_utf8' };
  for (const byte of bytes) {
    if ((byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d) || byte === 0x7f) {
      return { kind: 'file', status: 'binary' };
    }
  }
  try {
    return { kind: 'file', status: 'ok', text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), sizeBytes: bytes.length };
  } catch {
    return { kind: 'file', status: 'invalid_utf8' };
  }
}

export async function readProjectBytes(root: string, segments: string[], limit: number):
  Promise<{ status: 'ok'; bytes: Uint8Array } | { status: ProjectFileIssue }> {
  const checked = await checkProjectPath(root, segments);
  if (checked.status !== 'ok') return { status: checked.status };
  if (!checked.stats.isFile()) return { status: 'not_file' };
  // Hard links carry no canonical target path to check against the project.
  if (checked.stats.nlink !== 1n) return { status: 'blocked' };
  if (checked.stats.size > limit) return { status: 'too_large' };

  try {
    const file = await open(checked.path, readFlags);
    try {
      const actual = await file.stat({ bigint: true });
      if (!actual.isFile() || !sameRevision(checked.stats, actual) || !await checkUnchanged(root, segments, checked)) {
        return { status: 'changed' };
      }
      const buffer = new Uint8Array(Number(actual.size) + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length !== Number(actual.size) || !sameRevision(actual, await file.stat({ bigint: true })) ||
        !await checkUnchanged(root, segments, checked)) {
        return { status: 'changed' };
      }
      return { status: 'ok', bytes: buffer.subarray(0, length) };
    } finally {
      await file.close();
    }
  } catch (failure) {
    const status = await checkUnchanged(root, segments, checked) ? accessIssue(failure) : 'changed';
    return { status };
  }
}

export async function readProjectFile(root: string, segments: string[]): Promise<ProjectFileResult> {
  const result = await readProjectBytes(root, segments, MAX_PROJECT_PREVIEW_BYTES);
  return result.status === 'ok' ? textPreview(result.bytes) : { kind: 'file', status: result.status };
}

export async function readProjectMedia(root: string, segments: string[]): Promise<ProjectMediaResult> {
  const mime = projectMediaType(segments.at(-1) ?? '')
  if (!mime) return {kind:'media',status:'invalid_path'}
  const result = await readProjectBytes(root, segments, MAX_MEDIA_BYTES)
  return result.status === 'ok'
    ? {kind:'media',status:'ok',mime,base64:Buffer.from(result.bytes).toString('base64')}
    : {kind:'media',status:result.status}
}
