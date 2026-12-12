import { createHash } from 'node:crypto'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { parentPort, workerData } from 'node:worker_threads'
import { artifactBlobHash, isArtifactHash, MAX_ARTIFACT_BYTES, MAX_ARTIFACT_PROFILE_BYTES, MAX_ARTIFACTS_PER_PROFILE } from '../../../packages/contracts/artifacts'
import { isProjectFileSegment, isProjectPathShape } from '../../../packages/contracts/files'
import { ARTIFACT_SCHEMA_VERSION, artifactMime } from '../../../packages/core/artifacts'
import type { ProfileBackupEntry } from '../../../packages/core/profile-backup'
import { readProjectBytes } from '../../../packages/core/project-files'

async function validArtifactIndex(db: DatabaseSync, directory: string, entries: ProfileBackupEntry[]): Promise<boolean> {
  if (!Array.isArray(entries) || entries.length > MAX_ARTIFACTS_PER_PROFILE) return false
  const hashes = new Map<string, number>()
  let total = 0
  for (const entry of entries) {
    const hash = artifactBlobHash(entry.path)
    if (!hash || entry.sha256 !== hash || hashes.has(hash) || !Number.isSafeInteger(entry.sizeBytes) ||
        entry.sizeBytes < 0 || entry.sizeBytes > MAX_ARTIFACT_BYTES || (total += entry.sizeBytes) > MAX_ARTIFACT_PROFILE_BYTES) return false
    hashes.set(hash, entry.sizeBytes)
  }
  const blobs = db.prepare(`SELECT b.sha256, b.size_bytes AS sizeBytes, b.mime,
    EXISTS (SELECT 1 FROM artifacts a WHERE a.sha256 = b.sha256) AS referenced
    FROM artifact_blobs b LIMIT ?`).all(MAX_ARTIFACTS_PER_PROFILE + 1)
  if (blobs.length !== hashes.size || blobs.some(blob => !isArtifactHash(blob.sha256) ||
      typeof blob.sizeBytes !== 'number' || hashes.get(blob.sha256) !== blob.sizeBytes || blob.referenced !== 1 ||
      (blob.mime !== 'text/plain' && blob.mime !== 'application/octet-stream'))) return false
  const records = db.prepare(`SELECT a.segments, a.run_id AS runId, a.activation_id AS activationId, a.turn_id AS turnId,
    r.project_id AS runProject, a.project_id AS project, n.run_id AS activationRun,
    CASE WHEN a.turn_id IS NOT NULL THEN EXISTS (
      SELECT 1 FROM workflow_attempts t WHERE t.activation_id = a.activation_id AND t.turn_id = a.turn_id
    ) END AS matchingTurn
    FROM artifacts a LEFT JOIN workflow_runs r ON r.id = a.run_id LEFT JOIN workflow_activations n ON n.id = a.activation_id LIMIT ?`)
    .all(MAX_ARTIFACTS_PER_PROFILE + 1)
  const validRecords = records.length <= MAX_ARTIFACTS_PER_PROFILE && records.every(record => {
    if (typeof record.segments !== 'string' || record.segments.length > 8192) return false
    const segments: unknown = JSON.parse(record.segments)
    if (!isProjectPathShape(segments) || !segments.length || !segments.every(isProjectFileSegment)) return false
    if (record.runId === null) return record.activationId === null && record.turnId === null
    return record.runProject === record.project && record.activationRun === record.runId &&
      (record.turnId === null || record.matchingTurn === 1)
  })
  if (!validRecords) return false
  const mimes = new Map(blobs.map(blob => [blob.sha256, blob.mime]))
  for (const { path, sha256, sizeBytes } of entries) {
    const data = await readProjectBytes(directory, path.split('/'), MAX_ARTIFACT_BYTES)
    if (data.status !== 'ok' || data.bytes.byteLength !== sizeBytes || createHash('sha256').update(data.bytes).digest('hex') !== sha256 ||
        artifactMime(data.bytes) !== mimes.get(sha256)) return false
  }
  return true
}

export async function validDatabase(path: string, currentVersion: number, artifactEntries: ProfileBackupEntry[] = []): Promise<boolean> {
  const uri = pathToFileURL(path)
  uri.searchParams.set('immutable', '1')
  const db = new DatabaseSync(uri.href, { readOnly: true })
  try {
    db.exec('PRAGMA trusted_schema = OFF')
    const version = db.prepare('PRAGMA user_version').get()?.user_version
    const integrity = db.prepare('PRAGMA quick_check(1)').all()
    if (typeof version !== 'number' || version < 1 || version > currentVersion || integrity.length !== 1 || integrity[0].quick_check !== 'ok' ||
        db.prepare('PRAGMA foreign_key_check').get() || db.prepare("SELECT 1 FROM sqlite_schema WHERE type IN ('trigger','view') LIMIT 1").get()) return false
    const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(row => row.name))
    if (!['projects', 'conversations', 'turns', 'commands', 'events'].every(table => tables.has(table))) return false
    if (version < ARTIFACT_SCHEMA_VERSION) return artifactEntries.length === 0 && !tables.has('artifacts') && !tables.has('artifact_blobs')
    return tables.has('artifacts') && tables.has('artifact_blobs') && await validArtifactIndex(db, dirname(path), artifactEntries)
  } finally { db.close() }
}

const port = parentPort
if (port) void validDatabase(workerData.path, workerData.currentVersion, workerData.artifactEntries)
  .then(result => port.postMessage(result), () => port.postMessage(false))
