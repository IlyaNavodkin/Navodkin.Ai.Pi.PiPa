import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, open, opendir, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import type { Project } from '../contracts';
import { isProjectFileSegment, isProjectPathShape } from '../contracts/files';
import { isSkillId, isSkillIdList, isSkillName, type SkillCandidate, type SkillDiagnostic, type SkillSnapshot } from '../contracts/skills';
import { checkProjectPath, readProjectBytes } from './project-files';
import { RequestError } from './request-error';

export const SKILL_SNAPSHOT_DIRECTORY = 'skill-snapshots';
const STORAGE = SKILL_SNAPSHOT_DIRECTORY;
const MARKDOWN = 'SKILL.md';
const MANIFEST = 'manifest.json';
const DISABLED = 'disabled';
const MAX_FILES = 256;
export const MAX_SKILL_SNAPSHOT_PACKAGE_BYTES = 20 * 1024 * 1024;
const MAX_PACKAGE_BYTES = MAX_SKILL_SNAPSHOT_PACKAGE_BYTES;
const MAX_MARKDOWN_BYTES = 128 * 1024;
export const MAX_SKILL_SNAPSHOT_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_MANIFEST_BYTES = MAX_SKILL_SNAPSHOT_MANIFEST_BYTES;
const MAX_SCAN_BYTES = 64 * 1024 * 1024;
const MAX_SOURCE_ENTRIES = 2048;
const MAX_PACKAGE_ENTRIES = 1024;
const MAX_CANDIDATES = 128;
const MAX_CACHED = 512;
const PROJECT_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const SNAPSHOT_ID_STUB = '0'.repeat(64);
const unavailable = 'Снимок скилла недоступен. Обновите каталог и опубликуйте новую ревизию.';
const changed = 'Скилл изменился или недоступен. Обновите каталог и выберите его заново.';

type Source = SkillCandidate['source'];
type SkillMetadata = Omit<SkillCandidate, 'id'>;
type FileRecord = { path: string; sha256: string; size: number };
type Manifest = { metadata: SkillMetadata; files: FileRecord[] };
type Package = { manifest: Manifest; text: string; bytes: Map<string, Uint8Array> };
type CatalogRoot = { source: Source; anchor: string; segments: string[]; project?: Project };
type Locator = { root: CatalogRoot; markdown: string[]; singleFile: boolean };
type CachedCandidate = { locator: Locator; candidate: SkillCandidate };
type PiSkills = typeof import('@earendil-works/pi-coding-agent', { with: { 'resolution-mode': 'import' } });

class CatalogIssue extends Error {}

function digest(bytes: string | Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function snapshotId(manifest: Manifest): string {
  return digest(JSON.stringify(['pipa-skill-snapshot-v1', manifest]));
}

function candidateId(locator: Locator, manifest: Manifest): string {
  return digest(JSON.stringify(['pipa-skill-candidate-v1', locator.markdown, snapshotId(manifest)]));
}

function isSource(value: unknown): value is Source {
  return value === 'pi-user' || value === 'user-agents' || value === 'project-pi' || value === 'project-agents';
}

function validName(value: unknown): value is string {
  return isSkillName(value) && isProjectFileSegment(value);
}

function validDescription(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 1024 && value.trim().length > 0 && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value);
}

function manifestRecord(value: unknown): value is Manifest {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 2 || !('metadata' in value) || !('files' in value)) return false;
  const { metadata, files } = value;
  if (!metadata || typeof metadata !== 'object' || !('name' in metadata) || !validName(metadata.name) ||
      !('description' in metadata) || !validDescription(metadata.description) || !('source' in metadata) || !isSource(metadata.source) ||
      ('manualOnly' in metadata && metadata.manualOnly !== true)) return false;
  const project = metadata.source === 'project-pi' || metadata.source === 'project-agents';
  if (project ? !('projectId' in metadata) || typeof metadata.projectId !== 'string' || !PROJECT_ID.test(metadata.projectId)
    : 'projectId' in metadata) return false;
  if (Object.keys(metadata).length !== 3 + Number(project) + Number('manualOnly' in metadata)) return false;
  if (!Array.isArray(files) || files.length === 0 || files.length > MAX_FILES) return false;
  let total = 0;
  const seen = new Set<string>();
  for (const file of files) {
    if (!file || typeof file.path !== 'string' || !Object.hasOwn(file, 'path') || !Object.hasOwn(file, 'sha256') ||
        !Object.hasOwn(file, 'size') || Object.keys(file).length !== 3 || !file.path.split('/').every(isProjectFileSegment) ||
        !isProjectPathShape([STORAGE, SNAPSHOT_ID_STUB, metadata.name, ...file.path.split('/')]) ||
        !isSkillId(file.sha256) || !Number.isSafeInteger(file.size) || file.size < 0 ||
        (total += file.size) > MAX_PACKAGE_BYTES || seen.has(file.path.toLowerCase())) return false;
    seen.add(file.path.toLowerCase());
  }
  const markdown = files.find(item => item.path === MARKDOWN);
  return markdown !== undefined && markdown.size <= MAX_MARKDOWN_BYTES;
}

function declaredMetadata(text: string, value: Locator, parse: PiSkills['parseFrontmatter']): SkillMetadata {
  let fields: ReturnType<PiSkills['parseFrontmatter']>['frontmatter'];
  try { ({ frontmatter: fields } = parse(text)); }
  catch { throw new CatalogIssue('Не удалось разобрать метаданные SKILL.md.'); }
  // Pi defaults to the directory name when frontmatter does not supply a name.
  const parent = basename(dirname(join(value.root.anchor, ...value.root.segments, ...value.markdown)));
  const name = typeof fields.name === 'string' && fields.name ? fields.name : parent;
  const { description } = fields;
  if (!validName(name)) throw new CatalogIssue('Имя скилла должно содержать до 64 строчных латинских букв, цифр и одиночных дефисов.');
  if (!validDescription(description)) throw new CatalogIssue('Укажите описание скилла длиной до 1024 символов.');
  return { name, description, source: value.root.source,
    ...(value.root.project ? { projectId: value.root.project.id } : {}),
    ...(fields['disable-model-invocation'] === true ? { manualOnly: true } : {}) };
}

async function entries(anchor: string, segments: string[], budget: { left: number }): Promise<string[]> {
  const initial = await checkProjectPath(anchor, segments);
  if (initial.status !== 'ok' || !initial.stats.isDirectory()) throw new CatalogIssue('Папка недоступна или является ссылкой.');
  const directory = await opendir(initial.path);
  const names: string[] = [];
  for await (const entry of directory) {
    if (--budget.left < 0) throw new CatalogIssue('Превышен лимит файлов и папок скилла или источника.');
    names.push(entry.name);
  }
  const after = await checkProjectPath(anchor, segments);
  if (after.status !== 'ok' || initial.stats.dev !== after.stats.dev || initial.stats.ino !== after.stats.ino ||
      initial.stats.mtimeNs !== after.stats.mtimeNs || initial.stats.ctimeNs !== after.stats.ctimeNs) {
    throw new CatalogIssue('Содержимое папки изменилось при сканировании.');
  }
  return names.sort();
}

async function packageFiles(anchor: string, base: string[], singleEntry?: string, scan?: { bytes: number }) {
  let total = 0;
  const index = new Map<string, Uint8Array>();
  const names = new Set<string>();
  const budget = { left: MAX_PACKAGE_ENTRIES };
  async function visit(parts: string[], path: string): Promise<void> {
    const checked = await checkProjectPath(anchor, parts);
    if (checked.status !== 'ok') throw new CatalogIssue('Ссылка или неподдерживаемый путь внутри пакета скилла.');
    if (checked.stats.isDirectory()) {
      for (const name of await entries(anchor, parts, budget)) await visit([...parts, name], path ? `${path}/${name}` : name);
      return;
    }
    const normalized = path.toLowerCase();
    if (!checked.stats.isFile() || checked.stats.nlink !== 1n || !path || names.has(normalized)) {
      throw new CatalogIssue('Ссылка или неподдерживаемый файл внутри пакета скилла.');
    }
    const limit = Math.min(MAX_PACKAGE_BYTES - total, path === MARKDOWN ? MAX_MARKDOWN_BYTES : MAX_PACKAGE_BYTES, scan?.bytes ?? MAX_PACKAGE_BYTES);
    if (index.size === MAX_FILES || checked.stats.size > limit) throw new CatalogIssue('Превышен размер пакета, SKILL.md или каталога скиллов.');
    const file = await readProjectBytes(anchor, parts, limit);
    if (file.status !== 'ok') throw new CatalogIssue('Файл скилла недоступен или изменился при чтении.');
    total += file.bytes.length;
    if (scan) scan.bytes -= file.bytes.length;
    index.set(path, file.bytes);
    names.add(normalized);
  }
  await visit(singleEntry ? [...base, singleEntry] : base, singleEntry ? MARKDOWN : '');
  const files = [...index.keys()].sort().map(path => {
    const bytes = index.get(path)!;
    return { path, sha256: digest(bytes), size: bytes.length };
  });
  return { files, bytes: index };
}

async function decodeSnapshotManifest(anchor: string, id: string): Promise<{manifest: Manifest; bytes: Uint8Array} | undefined> {
  if (!isSkillId(id)) return;
  const file = await readProjectBytes(anchor, [STORAGE, id, MANIFEST], MAX_MANIFEST_BYTES);
  if (file.status !== 'ok') return;
  try {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(file.bytes));
    if (manifestRecord(value) && snapshotId(value) === id) return { manifest: value, bytes: file.bytes };
  } catch { /* Altered or unrecognized snapshot metadata. */ }
}

/** Reuse the catalog's pinned-package validation for backup; no Pi SDK load. */
export async function readPinnedSkillSnapshot(anchor: string, id: string): Promise<Map<string, Uint8Array>> {
  const validated = await decodeSnapshotManifest(anchor, id);
  if (!validated) throw new CatalogIssue(unavailable);
  const { manifest, bytes } = validated;
  const base = [STORAGE, id];
  const names = await entries(anchor, base, { left: 3 });
  const marked = manifest.metadata.name !== DISABLED && names.includes(DISABLED);
  const expected = [MANIFEST, manifest.metadata.name, ...(marked ? [DISABLED] : [])].sort();
  if (JSON.stringify(names) !== JSON.stringify(expected)) throw new CatalogIssue(unavailable);
  const pkg = await packageFiles(anchor, [...base, manifest.metadata.name]);
  if (JSON.stringify(pkg.files) !== JSON.stringify(manifest.files)) throw new CatalogIssue(unavailable);
  const result = new Map<string, Uint8Array>([[[...base, MANIFEST].join('/'), bytes]]);
  for (const [file, data] of pkg.bytes) result.set([...base, manifest.metadata.name, file].join('/'), data);
  if (marked) {
    const disabled = await readProjectBytes(anchor, [...base, DISABLED], 0);
    if (disabled.status !== 'ok' || disabled.bytes.length !== 0) throw new CatalogIssue(unavailable);
    result.set([...base, DISABLED].join('/'), disabled.bytes);
  }
  return result;
}

export class SkillCatalog {
  private readonly profile: string;
  private readonly cached = new Map<string, CachedCandidate>();
  private writes = Promise.resolve();

  constructor(profile: string, private readonly options: { homeDirectory?: string; agentDirectory?: string } = {}) {
    this.profile = resolve(profile);
  }

  async list(project?: Project): Promise<{ candidates: SkillCandidate[]; diagnostics: SkillDiagnostic[] }> {
    const pi = await import('@earendil-works/pi-coding-agent');
    const roots: CatalogRoot[] = [
      { source: 'pi-user', anchor: resolve(this.options.agentDirectory ?? pi.getAgentDir()), segments: ['skills'] },
      { source: 'user-agents', anchor: resolve(this.options.homeDirectory ?? homedir()), segments: ['.agents', 'skills'] },
    ];
    if (project) roots.push(
      { source: 'project-pi', anchor: project.root, segments: ['.pi', 'skills'], project: { ...project } },
      { source: 'project-agents', anchor: project.root, segments: ['.agents', 'skills'], project: { ...project } },
    );
    const candidates: SkillCandidate[] = [];
    const diagnostics: SkillDiagnostic[] = [];
    const scan = { bytes: MAX_SCAN_BYTES };
    for (const root of roots) {
      const location = await checkProjectPath(root.anchor, root.segments);
      if (location.status === 'not_found') continue;
      const issue = (parts: string[], error: unknown) => {
        if (diagnostics.length >= MAX_CANDIDATES) return;
        diagnostics.push({ source: root.source, path: parts.join('/') || '.',
          message: error instanceof CatalogIssue ? error.message : 'Не удалось прочитать локальный скилл.' });
      };
      if (location.status !== 'ok' || !location.stats.isDirectory()) {
        issue([], new CatalogIssue('Каталог скиллов недоступен или является ссылкой.'));
        continue;
      }
      const budget = { left: MAX_SOURCE_ENTRIES };
      const add = async (markdown: string[], singleFile: boolean) => {
        if (candidates.length >= MAX_CANDIDATES) return;
        const locator = { root, markdown, singleFile };
        try {
          const { manifest } = await this.read(locator, pi.parseFrontmatter, scan);
          const id = candidateId(locator, manifest);
          const candidate = { id, ...manifest.metadata };
          candidates.push(candidate);
          this.cached.delete(id);
          this.cached.set(id, { locator, candidate: { ...candidate } });
          if (this.cached.size > MAX_CACHED) this.cached.delete(this.cached.keys().next().value!);
        } catch (error) { issue(markdown, error); }
      };
      const visit = async (parts: string[]): Promise<void> => {
        if (candidates.length >= MAX_CANDIDATES || scan.bytes === 0) return;
        const names = await entries(root.anchor, [...root.segments, ...parts], budget);
        if (names.includes(MARKDOWN)) return add([...parts, MARKDOWN], false);
        for (const name of names) {
          if (candidates.length >= MAX_CANDIDATES || scan.bytes === 0) return;
          if (name.startsWith('.') || name === 'node_modules') continue;
          const child = [...parts, name];
          const checked = await checkProjectPath(root.anchor, [...root.segments, ...child]);
          if (checked.status !== 'ok') issue(child, new CatalogIssue('Каталог или файл скилла недоступен либо является ссылкой.'));
          else if (checked.stats.isDirectory()) await visit(child);
          else if (parts.length === 0 && name.endsWith('.md')) await add(child, true);
        }
      };
      try { await visit([]); } catch (error) { issue([], error); }
      if (candidates.length >= MAX_CANDIDATES || scan.bytes === 0) {
        issue([], new CatalogIssue('Превышен лимит каталога скиллов.'));
        break;
      }
    }
    return { candidates, diagnostics };
  }

  async preview(candidateId: string, project?: Project): Promise<{ candidate: SkillCandidate; text: string; files: string[] }> {
    const cached = this.cached.get(candidateId);
    const owner = cached?.locator.root.project;
    if (!cached || (owner && (owner.id !== project?.id || owner.root !== project.root))) throw new RequestError(changed);
    const { manifest, text } = await this.current(cached);
    return { candidate: { ...cached.candidate }, text, files: manifest.files.map(file => file.path) };
  }

  async revealDirectory(candidateId:string,project?:Project):Promise<string>{
    const cached=this.cached.get(candidateId),owner=cached?.locator.root.project;
    if(!cached||owner&&(owner.id!==project?.id||owner.root!==project.root))throw new RequestError(changed);
    await this.current(cached);
    const {root,markdown}=cached.locator;
    const checked=await checkProjectPath(root.anchor,[...root.segments,...markdown.slice(0,-1)]);
    if(checked.status!=='ok'||!checked.stats.isDirectory())throw new RequestError(changed);
    return checked.path;
  }

  async publish(candidateIds: readonly string[]): Promise<string[]> {
    if (!isSkillIdList(candidateIds)) throw new RequestError('Выберите до 16 разных скиллов.');
    const selected = candidateIds.map(id => this.cached.get(id));
    if (!selected.every(item => item !== undefined)) throw new RequestError(changed);
    if (new Set(selected.map(item => item.candidate.name)).size !== selected.length) {
      throw new RequestError('Выберите один скилл для каждого имени.');
    }
    if (new Set(selected.flatMap(({ candidate }) => candidate.projectId ? [candidate.projectId] : [])).size > 1) {
      throw new RequestError('Выберите проектные скиллы из одного проекта.');
    }
    return this.write(async () => {
      const ids: string[] = [];
      for (const candidate of selected) ids.push(await this.store(await this.current(candidate)));
      return ids;
    });
  }

  async snapshots(ids: readonly string[]): Promise<SkillSnapshot[]> {
    if (!isSkillIdList(ids)) throw new RequestError(unavailable);
    const result: SkillSnapshot[] = [];
    for (const id of ids) {
      const manifest = await this.manifest(id);
      if (manifest) result.push({ id, ...manifest.metadata, status: await this.status(id, manifest) });
    }
    return result;
  }

  async resolve(ids: readonly string[], projectId: string): Promise<Array<{ name: string; filePath: string; sha256: string }>> {
    if (!isSkillIdList(ids)) throw new RequestError(unavailable);
    const result: Array<{ name: string; filePath: string; sha256: string }> = [];
    const seen = new Set<string>();
    for (const id of ids) {
      const manifest = await this.manifest(id);
      if (!manifest || (manifest.metadata.projectId && manifest.metadata.projectId !== projectId) || seen.has(manifest.metadata.name) ||
          await this.status(id, manifest) !== 'enabled') throw new RequestError(unavailable);
      const { name } = manifest.metadata;
      seen.add(name);
      result.push({ name, filePath: join(this.profile, STORAGE, id, name, MARKDOWN),
        sha256: manifest.files.find(file => file.path === MARKDOWN)!.sha256 });
    }
    return result;
  }

  async disable(id: string): Promise<SkillSnapshot> {
    return this.write(async () => {
      const manifest = await this.manifest(id);
      if (!manifest) throw new RequestError(unavailable);
      const root = await checkProjectPath(this.profile, [STORAGE, id]);
      if (root.status !== 'ok' || !root.stats.isDirectory()) throw new RequestError(unavailable);
      try { await (await open(join(root.path, DISABLED), 'wx', 0o600)).close(); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw new RequestError(unavailable); }
      return { id, ...manifest.metadata, status: 'disabled' };
    });
  }

  private write<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.writes.then(operation);
    this.writes = result.then(() => undefined, () => undefined);
    return result;
  }

  private async read(locator: Locator, parse: PiSkills['parseFrontmatter'], scan?: { bytes: number }): Promise<Package> {
    const { root, markdown, singleFile } = locator;
    const base = [...root.segments, ...markdown.slice(0, -1)];
    const { files, bytes } = await packageFiles(root.anchor, base, singleFile ? markdown.at(-1) : undefined, scan);
    const content = bytes.get(MARKDOWN);
    if (!content) throw new CatalogIssue('Файл SKILL.md недоступен.');
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(content); }
    catch { throw new CatalogIssue('Файл SKILL.md должен быть в UTF-8.'); }
    if (text.includes('\0')) throw new CatalogIssue('Файл SKILL.md должен быть текстовым.');
    const manifest = { metadata: declaredMetadata(text, locator, parse), files };
    if (!manifestRecord(manifest)) throw new CatalogIssue('Пакет скилла не помещается в хранилище профиля.');
    return { manifest, text, bytes };
  }

  private async current({ locator, candidate }: CachedCandidate): Promise<Package> {
    try {
      const { parseFrontmatter } = await import('@earendil-works/pi-coding-agent');
      const source = await this.read(locator, parseFrontmatter);
      if (candidateId(locator, source.manifest) === candidate.id) return source;
    } catch { /* The selected source can no longer be reproduced. */ }
    throw new RequestError(changed);
  }

  private async manifest(id: string): Promise<Manifest | undefined> {
    return (await decodeSnapshotManifest(this.profile, id))?.manifest;
  }

  private async status(id: string, manifest: Manifest): Promise<SkillSnapshot['status']> {
    const revoked = await checkProjectPath(this.profile, [STORAGE, id, DISABLED]);
    if (revoked.status === 'ok') return 'disabled';
    if (revoked.status !== 'not_found') return 'unavailable';
    try {
      const { files } = await packageFiles(this.profile, [STORAGE, id, manifest.metadata.name]);
      if (JSON.stringify(files) !== JSON.stringify(manifest.files)) return 'unavailable';
      const latest = await checkProjectPath(this.profile, [STORAGE, id, DISABLED]);
      return latest.status === 'not_found' ? 'enabled' : latest.status === 'ok' ? 'disabled' : 'unavailable';
    } catch { return 'unavailable'; }
  }

  private async store({ manifest, bytes }: Package): Promise<string> {
    const id = snapshotId(manifest);
    const parent = await checkProjectPath(this.profile, []);
    if (parent.status !== 'ok' || !parent.stats.isDirectory()) throw new RequestError(unavailable);
    const storage = join(parent.path, STORAGE);
    await mkdir(storage, { mode: 0o700 }).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw new RequestError(unavailable);
    });
    const checkedStorage = await checkProjectPath(this.profile, [STORAGE]);
    if (checkedStorage.status !== 'ok' || !checkedStorage.stats.isDirectory()) throw new RequestError(unavailable);
    const existing = await checkProjectPath(this.profile, [STORAGE, id]);
    if (existing.status !== 'not_found') {
      if (await this.manifest(id) && await this.status(id, manifest) === 'enabled') return id;
      throw new RequestError(unavailable);
    }
    const stage = await mkdtemp(join(storage, '.stage-'));
    try {
      for (const [file, contents] of bytes) {
        const output = join(stage, manifest.metadata.name, ...file.split('/'));
        await mkdir(dirname(output), { recursive: true, mode: 0o700 });
        await writeFile(output, contents, { flag: 'wx', mode: 0o600 });
      }
      await writeFile(join(stage, MANIFEST), JSON.stringify(manifest), { flag: 'wx', mode: 0o600 });
      const final = await checkProjectPath(this.profile, [STORAGE, basename(stage)]);
      if (final.status !== 'ok' || !final.stats.isDirectory()) throw new RequestError(unavailable);
      await rename(stage, join(storage, id));
      return id;
    } catch { throw new RequestError(unavailable); }
    finally {
      const stagedPath = await checkProjectPath(this.profile, [STORAGE, basename(stage)]);
      if (stagedPath.status === 'ok' && stagedPath.stats.isDirectory() && relative(storage, dirname(stagedPath.path)) === '') {
        await rm(stagedPath.path, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }
}
