import { mkdir, opendir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { isProjectFileSegment, isProjectPathShape } from '../contracts/files';
import { isSkillId, isSkillIdList, isSkillName } from '../contracts/skills';
import { checkProjectPath } from './project-files';
import { RequestError } from './request-error';
import {
  MAX_SKILL_SNAPSHOT_MANIFEST_BYTES, MAX_SKILL_SNAPSHOT_PACKAGE_BYTES,
  readPinnedSkillSnapshot, SKILL_SNAPSHOT_DIRECTORY as storage,
} from './skill-catalog';

const maxSnapshots = 256;
const maxRevisions = 65_536;
export const MAX_BACKUP_SKILL_BYTES = 128 * 1024 * 1024;
export const MAX_BACKUP_SKILL_FILES = 4096;
const invalid = () => new RequestError('Закреплённые снимки скиллов повреждены, отсутствуют или превышают лимит резервной копии.');

export function skillBackupPath(path: string): {id: string; limit: number} | undefined {
  const parts = path.split('/');
  const [, id, component] = parts;
  if (parts[0] !== storage || !isSkillId(id) || !isProjectPathShape(parts) || !parts.every(isProjectFileSegment)) return;
  if (parts.length === 3 && component === 'manifest.json') return { id, limit: MAX_SKILL_SNAPSHOT_MANIFEST_BYTES };
  if (parts.length === 3 && component === 'disabled') return { id, limit: 0 };
  if (parts.length < 4 || !isSkillName(component)) return;
  return { id, limit: MAX_SKILL_SNAPSHOT_PACKAGE_BYTES };
}

function referenced(database: string): Set<string> {
  const uri = pathToFileURL(database);
  uri.searchParams.set('immutable', '1');
  const db = new DatabaseSync(uri.href, { readOnly: true });
  const ids = new Set<string>();
  try {
    db.exec('PRAGMA trusted_schema = OFF');
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'agent_revisions' AND type = 'table'").get()) return ids;
    let count = 0;
    for (const { settings } of db.prepare('SELECT settings FROM agent_revisions LIMIT ?').iterate(maxRevisions + 1)) {
      if (++count > maxRevisions || typeof settings !== 'string' || settings.length > 256 * 1024) throw invalid();
      const value: unknown = JSON.parse(settings);
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
      if (!('skillSnapshotIds' in value)) continue;
      if (!isSkillIdList(value.skillSnapshotIds)) throw invalid();
      for (const id of value.skillSnapshotIds) { ids.add(id); if (ids.size > maxSnapshots) throw invalid(); }
    }
    return ids;
  } finally { db.close(); }
}

function budget() {
  let total = 0, count = 0;
  return (bytes: Uint8Array) => {
    if (++count > MAX_BACKUP_SKILL_FILES || (total += bytes.length) > MAX_BACKUP_SKILL_BYTES) throw invalid();
  };
}

export async function copyPinnedSkills(profile: string, stage: string, database: string): Promise<void> {
  try {
    const consume = budget();
    for (const id of referenced(database)) {
      for (const [path, bytes] of await readPinnedSkillSnapshot(profile, id)) {
        consume(bytes);
        const dst = join(stage, ...path.split('/'));
        await mkdir(dirname(dst), { mode: 0o700, recursive: true });
        await writeFile(dst, bytes, { flag: 'wx', mode: 0o600 });
      }
    }
  } catch { throw invalid(); }
}

export async function collectPinnedSkillPaths(root: string, signal?: AbortSignal): Promise<string[]> {
  const dir = await checkProjectPath(root, [storage]);
  if (dir.status === 'not_found') return [];
  if (dir.status !== 'ok' || !dir.stats.isDirectory()) throw invalid();
  const result: string[] = [], consume = budget();
  let snapshots = 0;
  for await (const entry of await opendir(dir.path)) {
    signal?.throwIfAborted();
    if (++snapshots > maxSnapshots || !entry.isDirectory() || !isSkillId(entry.name)) throw invalid();
    for (const [path, bytes] of await readPinnedSkillSnapshot(root, entry.name)) { consume(bytes); result.push(path); }
  }
  if (!snapshots) throw invalid();
  return result;
}

export function verifyPinnedSkillPayload(database: string, files: readonly {path: string}[]): void {
  const actual = new Set(files.flatMap(({ path }) => skillBackupPath(path)?.id ?? []));
  const required = referenced(database);
  if (actual.size !== required.size || [...actual].some(id => !required.has(id))) throw invalid();
}
