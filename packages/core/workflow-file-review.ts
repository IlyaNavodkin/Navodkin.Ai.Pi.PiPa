import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { MAX_PROJECT_PREVIEW_BYTES } from '../contracts/files';
import type { WorkflowFileComparison } from '../contracts/workflow-run';
import { checkProjectPath, listProjectFiles, readProjectBytes } from './project-files';

const MAX_DIRECTORIES = 64;
const MAX_FILES = 512;
const MAX_PATH_BYTES = 128 * 1024;
const MAX_READ_BYTES = 8 * 1024 * 1024;
const MAX_SCAN_MS = 750;
const BATCH_SIZE = 6;

type Fingerprint = { path: string; size: number; modified: string; sha256?: string };

// Only relative names and fingerprints persist. Never reopen paths from a saved baseline.
export interface WorkflowFileBaseline {
  capturedAt: string;
  partial: boolean;
  files: Fingerprint[];
  incomplete: string[];
  limited?: string[];
}

export async function captureWorkflowFiles(root: string): Promise<WorkflowFileBaseline> {
  const deadline = performance.now() + MAX_SCAN_MS;
  const snapshot: WorkflowFileBaseline = { capturedAt: new Date().toISOString(), partial: false, files: [], incomplete: [] };
  const pending: string[][] = [[]];
  let pathBytes = 0;
  let remaining = MAX_READ_BYTES;

  function skip(path: string) {
    snapshot.partial = true;
    snapshot.incomplete.push(path);
  }

  function stop(index: number) {
    // Samples can end at different directories. A path outside the other sample
    // provides no evidence of a change, even if it is visible in this one.
    snapshot.partial = true;
    snapshot.limited = pending.slice(index).map(segments => segments.join('/'));
    return snapshot;
  }

  async function fingerprint(segments: string[]): Promise<Fingerprint | undefined> {
    const path = segments.join('/');
    const checked = await checkProjectPath(root, segments);
    if (checked.status !== 'ok' || !checked.stats.isFile() || checked.stats.nlink !== 1n) {
      skip(path);
      return;
    }
    const size = Number(checked.stats.size);
    const modified = checked.stats.mtimeNs.toString();
    if (size > MAX_PROJECT_PREVIEW_BYTES || size + 1 > remaining || performance.now() >= deadline) {
      snapshot.partial = true;
      return { path, size, modified };
    }
    // Reserve before awaiting another read. readProjectBytes also checks for growth by one byte.
    remaining -= size + 1;
    const result = await readProjectBytes(root, segments, size);
    if (result.status !== 'ok' || result.bytes.length !== size) {
      skip(path);
      return;
    }
    return { path, size, modified, sha256: createHash('sha256').update(result.bytes).digest('hex') };
  }

  // Breadth first, with the same path, junction and hard-link checks used by the Files pane.
  // Stop scheduling work at the deadline, allowing the last bounded batch to close its handles.
  for (const [index, directory] of pending.entries()) {
    if (performance.now() >= deadline) return stop(index);
    const listing = await listProjectFiles(root, directory);
    if (listing.status !== 'ok') { skip(directory.join('/')); continue; }
    if (listing.truncated) skip(directory.join('/'));
    const candidates: string[][] = [];
    for (const entry of listing.entries) {
      const segments = [...directory, entry.name];
      const path = segments.join('/');
      pathBytes += Buffer.byteLength(path);
      if (pathBytes > MAX_PATH_BYTES) return stop(index);
      if (/^(?:\.git|node_modules)$/i.test(entry.name)) { snapshot.partial = true; continue; }
      if (entry.type === 'blocked') { skip(path); continue; }
      if (entry.type === 'directory') {
        if (pending.length < MAX_DIRECTORIES) pending.push(segments);
        else skip(path);
      } else candidates.push(segments);
    }
    for (let i = 0; i < candidates.length;) {
      if (performance.now() >= deadline || snapshot.files.length >= MAX_FILES) return stop(index);
      const batch = candidates.slice(i, i + Math.min(BATCH_SIZE, MAX_FILES - snapshot.files.length));
      for (const file of await Promise.all(batch.map(fingerprint))) if (file) snapshot.files.push(file);
      i += batch.length;
    }
  }
  return snapshot;
}

function absence(snapshot: WorkflowFileBaseline, path: string, change: 'added' | 'deleted') {
  const covers = (prefix: string) => !prefix || prefix === path || path.startsWith(prefix + '/');
  if (snapshot.limited?.some(covers)) return;
  return snapshot.incomplete.some(covers) ? 'uncertain' : change;
}

export async function compareWorkflowFiles(root: string, baseline: WorkflowFileBaseline): Promise<WorkflowFileComparison> {
  const current = await captureWorkflowFiles(root);
  const changes: WorkflowFileComparison['changes'] = [];
  const previous = new Map(baseline.files.map(file => [file.path, file]));
  for (const file of current.files) {
    const { path } = file;
    const before = previous.get(path);
    previous.delete(path);
    if (!before) {
      const status = absence(baseline, path, 'added');
      if (status) changes.push({ path, status });
    } else if (before.size !== file.size || (before.sha256 && file.sha256 && before.sha256 !== file.sha256)) {
      changes.push({ path, status: 'modified' });
    } else if ((!before.sha256 || !file.sha256) && before.modified !== file.modified) {
      changes.push({ path, status: 'uncertain' });
    }
  }
  for (const path of previous.keys()) {
    const status = absence(current, path, 'deleted');
    if (status) changes.push({ path, status });
  }
  changes.sort((a, b) => a.path.localeCompare(b.path, 'ru', { numeric: true }));
  return { kind: 'workflow_file_comparison', capturedAt: baseline.capturedAt, checkedAt: current.capturedAt,
    partial: baseline.partial || current.partial, changes };
}
