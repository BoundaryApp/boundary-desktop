import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { slugify, uniqueSlug } from '../../../../shared/utils/slug';
import { expandHome } from '../../../expandHome';
import { writeFileAtomic } from '../../../fsAtomic';
import { THIS_HOST } from '../../../thisHost';
import { loadYaml } from '../../loadYaml';
import type {
  HermesSourceNextStep,
  HermesSourceRow,
  HermesSourceSpec,
  HermesSourceVisibility,
} from '../../../../shared/types/hermesProjectTypes';
import { isPathUnder, samePath } from '../../hostPaths';
import { hostPathForStack, stackPathForHost } from '../stackPaths';
import { errorText } from '../../../../shared/utils/errorText';
import { isRecord } from '../../../../shared/utils/isRecord';

export const SOURCES_NAME = 'sources.yaml';
const INDEX_NAME = 'INDEX.md';
export const MANIFEST_NAME = '.index-manifest.json';
const MANIFEST_VERSION = 2;
const INDEX_CAP_PER_SOURCE = 200;
const SOURCE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/;
const IMPLEMENTED_RETRIEVAL = 'files' as const;
const RESERVED_RETRIEVAL = new Set(['lightrag', 'both']);
const DEFAULT_INCLUDE = ['**/*.md', '**/*.txt'];
const SKIP_NAMES = new Set([
  'AGENTS.md',
  'INDEX.md',
  'README.md',
  SOURCES_NAME,
  MANIFEST_NAME,
]);
const SKIP_DIR_NAMES = new Set([
  'templates',
  'applications',
  'artifacts',
  'drafts',
  'node_modules',
]);

const FRONTMATTER_DESC = /^---\s*\n[\s\S]*?^description:\s*(.+?)\s*$[\s\S]*?\n---\s*\n/m;
const ATX_HEADING = /^#\s+(.+)$/m;

class SourcesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SourcesError';
  }
}

export interface MountRoots {
  contextRoots: string[];
  codingRoots: string[];
}

export interface CatalogFile {
  path: string;
  description: string;
  sourceId: string;
  size: number;
  /** Exact, as Python's `st_mtime_ns`: nanoseconds don't fit a double. */
  mtimeNs: bigint;
  sha256: string;
}

export interface LoadedSources {
  sources: HermesSourceSpec[];
  explicit: boolean;
}

function defaultSources(): HermesSourceSpec[] {
  return [
    {
      id: 'project',
      path: '.',
      retrieval: IMPLEMENTED_RETRIEVAL,
      include: [...DEFAULT_INCLUDE],
      exclude: [],
    },
  ];
}

/** On Windows, a colon after a lone drive letter (`C:\x`) doesn't separate entries. */
const WINDOWS_LIST_SEPARATOR = /(?<!(?:^|:)[A-Za-z]):/;

/**
 * A stack path list (colon-separated) as host paths. Entries are container paths, except
 * host-path variables such as `OPENCODE_WORKSPACE_HOST`, which on Windows can hold `C:\...`.
 */
export function splitColonPaths(
  raw: string | undefined | null,
  platform: NodeJS.Platform = process.platform
): string[] {
  if (!raw) return [];
  return raw
    .split(platform === 'win32' ? WINDOWS_LIST_SEPARATOR : ':')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => hostPathForStack(part, platform));
}

function asStringList(value: unknown, field: string, sourceId: string): string[] {
  if (value == null) return [];
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const item of value) {
      if (typeof item !== 'string' || !item.trim()) {
        throw new SourcesError(
          `source ${sourceId}: ${field} entries must be non-empty strings`
        );
      }
      out.push(item.trim());
    }
    return out;
  }
  throw new SourcesError(`source ${sourceId}: ${field} must be a list of strings`);
}

export function sourcesFromData(data: unknown): HermesSourceSpec[] {
  if (data == null || (typeof data === 'object' && Object.keys(data as object).length === 0)) {
    return defaultSources();
  }
  if (!isRecord(data)) {
    throw new SourcesError('sources.yaml must be a mapping');
  }
  const root = data;
  const version = root.version ?? 1;
  if (version !== 1) {
    throw new SourcesError(`unsupported sources.yaml version: ${String(version)}`);
  }
  const rawSources = root.sources;
  if (rawSources == null) return defaultSources();
  if (!Array.isArray(rawSources)) {
    throw new SourcesError("sources.yaml 'sources' must be a list");
  }
  if (rawSources.length === 0) return defaultSources();

  const seen = new Set<string>();
  const out: HermesSourceSpec[] = [];
  rawSources.forEach((item, idx) => {
    if (!isRecord(item)) {
      throw new SourcesError(`sources[${idx}] must be a mapping`);
    }
    const row = item;
    const sid = String(row.id ?? '').trim();
    if (!sid) throw new SourcesError(`sources[${idx}] is missing id`);
    if (!SOURCE_ID_RE.test(sid)) {
      throw new SourcesError(
        `invalid source id ${JSON.stringify(sid)} (use letters, numbers, hyphen, underscore)`
      );
    }
    if (seen.has(sid)) throw new SourcesError(`duplicate source id: ${sid}`);
    seen.add(sid);
    const rawPath = row.path;
    if (rawPath == null || !String(rawPath).trim()) {
      throw new SourcesError(`source ${sid}: path is required`);
    }
    const retrieval = String(row.retrieval ?? IMPLEMENTED_RETRIEVAL).trim();
    if (RESERVED_RETRIEVAL.has(retrieval)) {
      throw new SourcesError(
        `retrieval ${JSON.stringify(retrieval)} is not implemented yet (source id=${sid})`
      );
    }
    if (retrieval !== IMPLEMENTED_RETRIEVAL) {
      throw new SourcesError(
        `unknown retrieval ${JSON.stringify(retrieval)} (source id=${sid})`
      );
    }
    const include = asStringList(row.include, 'include', sid);
    const exclude = asStringList(row.exclude, 'exclude', sid);
    out.push({
      id: sid,
      path: String(rawPath).trim(),
      retrieval: IMPLEMENTED_RETRIEVAL,
      include: include.length > 0 ? include : [...DEFAULT_INCLUDE],
      exclude,
    });
  });
  return out;
}

export function parseSourcesYaml(text: string): HermesSourceSpec[] {
  let data: unknown;
  try {
    data = loadYaml(text) ?? {};
  } catch (err) {
    throw new SourcesError(`invalid sources.yaml: ${errorText(err)}`);
  }
  return sourcesFromData(data);
}

/**
 * Whether a source names a folder outside the project's own, by an absolute or `~/` path. Such a
 * folder is mounted as a context root of its own; a relative source is inside the project's mount.
 */
export function isOutsideSource(spec: HermesSourceSpec): boolean {
  return spec.path.startsWith('/') || spec.path.startsWith('~/');
}

/**
 * The host folder a source names, whether or not it exists: `~/` under the home folder, an
 * absolute path as written, anything else under the project folder. Throws `SourcesError` for
 * `~` alone.
 */
export function sourceHostPath(projectRoot: string, spec: HermesSourceSpec): string {
  const raw = spec.path;
  if (raw === '~') {
    throw new SourcesError(`source ${spec.id}: path must not be $HOME alone`);
  }
  if (raw.startsWith('~/')) return path.resolve(expandHome(raw));
  if (raw.startsWith('/')) return path.resolve(raw);
  return path.resolve(projectRoot, raw);
}

/** The folders a project's sources name outside its own folder, which are mounted as context roots. */
export function extraHostPathsFromSources(projectRoot: string, sources: readonly HermesSourceSpec[]): string[] {
  return sources.filter(isOutsideSource).map((spec) => sourceHostPath(projectRoot, spec));
}

export function pathCoveredByRoots(hostPath: string, roots: readonly string[]): boolean {
  const resolved = path.resolve(hostPath);
  return roots.some((root) => isPathUnder(resolved, root));
}

/** Host paths as a stack path list: container paths, colon-separated. */
export function serializeColonPaths(
  paths: readonly string[],
  platform: NodeJS.Platform = process.platform
): string {
  return paths.map((item) => stackPathForHost(item, platform)).join(':');
}

export function filterMountableContextRoots(
  candidates: readonly string[],
  options: {
    home: string;
    codingRoots: readonly string[];
    requireDirectory?: boolean;
  }
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of candidates) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed);
    if (resolved === path.resolve('/') || samePath(resolved, options.home)) continue;
    if (pathCoveredByRoots(resolved, options.codingRoots)) continue;
    if (options.requireDirectory) {
      try {
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) continue;
      } catch {
        continue;
      }
    }
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    out.push(resolved);
  }
  out.sort((left, right) => left.localeCompare(right));
  return out;
}

export function serializeSourcesYaml(sources: HermesSourceSpec[]): string {
  const lines = [
    '# Hand-edited source registry. INDEX.md is generated — do not edit the tables.',
    '# Extra host directories are remounted by Boundary (read-only).',
    '# Use Add folder on the Sources rail. Do not prefix /opt/projects.',
    '# retrieval: files (implemented) | lightrag | both (reserved; indexer refuses)',
    'version: 1',
    'sources:',
  ];
  for (const spec of sources) {
    lines.push(`  - id: ${spec.id}`);
    lines.push(`    path: ${spec.path === '.' ? '.' : JSON.stringify(spec.path)}`);
    lines.push(`    retrieval: ${spec.retrieval}`);
    if (spec.include.length > 0) {
      lines.push(`    include: [${spec.include.map((p) => JSON.stringify(p)).join(', ')}]`);
    }
    if (spec.exclude.length > 0) {
      lines.push(`    exclude: [${spec.exclude.map((p) => JSON.stringify(p)).join(', ')}]`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export function loadSources(projectRoot: string): LoadedSources {
  const file = path.join(projectRoot, SOURCES_NAME);
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
    return { sources: defaultSources(), explicit: false };
  }
  const text = fs.readFileSync(file, 'utf8');
  return { sources: parseSourcesYaml(text), explicit: true };
}

function resolveSourceRoot(projectRoot: string, spec: HermesSourceSpec): string {
  const root = sourceHostPath(projectRoot, spec);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new SourcesError(`source ${spec.id}: path is not a directory: ${root}`);
  }
  return root;
}

/** The folder a project source lists, by id; throws `SourcesError` when it isn't there. */
export function sourceFolderRoot(projectRoot: string, sourceId: string): string {
  const spec = loadSources(projectRoot).sources.find((row) => row.id === sourceId);
  if (!spec) throw new SourcesError(`Source ${sourceId} was not listed.`);
  return resolveSourceRoot(projectRoot, spec);
}

function globToRegExp(pattern: string): RegExp {
  let i = 0;
  let out = '^';
  while (i < pattern.length) {
    if (pattern.startsWith('**/', i)) {
      out += '(?:.*/)?';
      i += 3;
      continue;
    }
    if (pattern[i] === '*' && pattern[i + 1] === '*') {
      out += '.*';
      i += 2;
      continue;
    }
    if (pattern[i] === '*') {
      out += '[^/]*';
      i += 1;
      continue;
    }
    if (pattern[i] === '?') {
      out += '[^/]';
      i += 1;
      continue;
    }
    if ('+.^$()[]{}|\\'.includes(pattern[i] ?? '')) {
      out += `\\${pattern[i]}`;
      i += 1;
      continue;
    }
    out += pattern[i];
    i += 1;
  }
  out += '$';
  return new RegExp(out);
}

export function globMatch(rel: string, pattern: string): boolean {
  const relN = rel.replace(/^\.\//, '');
  const pat = pattern.replace(/^\.\//, '');
  const matches = (value: string, glob: string) => globToRegExp(glob).test(value);
  if (matches(relN, pat)) return true;
  const parts = relN.split('/');
  for (let i = 0; i < parts.length; i += 1) {
    const suffix = parts.slice(i).join('/');
    if (matches(suffix, pat)) return true;
    if (pat.startsWith('**/') && matches(suffix, pat.slice(3))) return true;
  }
  return false;
}

export function shouldSkipRel(rel: string): boolean {
  const parts = rel.split('/').filter(Boolean);
  if (parts.length === 0) return true;
  const name = parts[parts.length - 1];
  if (name && SKIP_NAMES.has(name)) return true;
  for (const part of parts.slice(0, -1)) {
    if (SKIP_DIR_NAMES.has(part) || part.startsWith('.')) return true;
  }
  return Boolean(name?.startsWith('.'));
}

function stripFrontmatter(content: string): string {
  const text = content.replace(/^\uFEFF/, '');
  if (!text.startsWith('---')) return text;
  const lines = text.split(/(?<=\n)/);
  if (!lines[0] || lines[0].trim() !== '---') return text;
  for (let idx = 1; idx < lines.length; idx += 1) {
    const trimmed = lines[idx]?.trim();
    if (trimmed === '---' || trimmed === '...') {
      return lines.slice(idx + 1).join('').replace(/^\n/, '');
    }
  }
  return text;
}

function descriptionFor(filePath: string, content: string): string {
  const match = FRONTMATTER_DESC.exec(content.replace(/^\uFEFF/, ''));
  if (match?.[1]) {
    const desc = match[1].trim().replace(/^['"]|['"]$/g, '');
    if (desc) return desc;
  }
  const heading = ATX_HEADING.exec(stripFrontmatter(content));
  if (heading?.[1]) return heading[1].trim();
  return path
    .basename(filePath, path.extname(filePath))
    .replace(/[-_]/g, ' ');
}

function indexPathFor(filePath: string, projectRoot: string): string {
  const resolved = path.resolve(filePath);
  const root = path.resolve(projectRoot);
  if (isPathUnder(resolved, root)) {
    return path.relative(root, resolved).split(path.sep).join('/');
  }
  return resolved;
}

/**
 * A checkout of the agent stack with its own state: `docker-compose.yml` beside `data/hermes`.
 * Its `data/` holds Hermes sessions, cron output, logs and pastes, so an index row would leak
 * each file's heading. The stack's indexer uses the same marker (`is_stack_checkout`).
 */
function isStackCheckout(folder: string): boolean {
  try {
    return (
      fs.statSync(path.join(folder, 'docker-compose.yml')).isFile() &&
      fs.statSync(path.join(folder, 'data', 'hermes')).isDirectory()
    );
  } catch {
    return false;
  }
}

/**
 * Whether the walk descends into `name` under `parent`. Hidden folders and SKIP_DIR_NAMES
 * would be skipped by shouldSkipRel anyway; a stack checkout's `data/` would not. The stack's
 * walker prunes the same folders, so both sides list the same files.
 */
function walkSkipsDir(parent: string, name: string): boolean {
  if (name.startsWith('.') || SKIP_DIR_NAMES.has(name)) return true;
  return name === 'data' && isStackCheckout(parent);
}

async function walkFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (!dir) continue;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!walkSkipsDir(dir, entry.name)) stack.push(full);
        continue;
      }
      if (entry.isFile()) out.push(full);
    }
  }
  return out.sort((a, b) => a.localeCompare(b));
}

/**
 * The paths (relative to `root`) that git ignores there. Empty when `root` isn't in a
 * repository or git can't run, so such a folder is indexed in full.
 */
function gitIgnored(root: string, rels: readonly string[]): Promise<Set<string>> {
  return new Promise((resolve) => {
    if (rels.length === 0) {
      resolve(new Set());
      return;
    }
    let child: ChildProcess;
    try {
      child = spawn('git', ['check-ignore', '--stdin', '-z'], {
        cwd: root,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
    } catch {
      resolve(new Set());
      return;
    }
    const chunks: Buffer[] = [];
    child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.on('error', () => resolve(new Set()));
    // 0: some ignored, 1: none ignored, 128: not a repository or another fatal error.
    child.on('close', (code) => {
      if (code !== 0) {
        resolve(new Set());
        return;
      }
      resolve(new Set(Buffer.concat(chunks).toString('utf8').split('\0').filter(Boolean)));
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(`${rels.join('\0')}\0`);
  });
}

async function iterSourceFiles(
  sourceRoot: string,
  spec: HermesSourceSpec
): Promise<string[]> {
  const files: string[] = [];
  const rels: string[] = [];
  for (const filePath of await walkFiles(sourceRoot)) {
    const rel = path.relative(sourceRoot, filePath).split(path.sep).join('/');
    if (shouldSkipRel(rel)) continue;
    if (spec.exclude.some((pat) => globMatch(rel, pat))) continue;
    if (!spec.include.some((pat) => globMatch(rel, pat))) continue;
    files.push(filePath);
    rels.push(rel);
  }
  // Extra sources leave out what their repository ignores, such as a stack's data folder of
  // agent profiles and caches. The hub keeps every file: the stack's own freshness check
  // walks it without git, and the two must list the same files.
  if (spec.path === '.') return files;
  const ignored = await gitIgnored(sourceRoot, rels);
  if (ignored.size === 0) return files;
  return files.filter((_, i) => !ignored.has(rels[i] ?? ''));
}

export async function buildCatalog(
  projectRoot: string,
  sources: HermesSourceSpec[],
  cap = INDEX_CAP_PER_SOURCE
): Promise<{ files: CatalogFile[]; warnings: string[] }> {
  const files: CatalogFile[] = [];
  const warnings: string[] = [];
  for (const spec of sources) {
    let sourceRoot: string;
    try {
      sourceRoot = resolveSourceRoot(projectRoot, spec);
    } catch (err) {
      warnings.push(errorText(err));
      continue;
    }
    let found = await iterSourceFiles(sourceRoot, spec);
    if (cap && found.length > cap) {
      warnings.push(
        `source ${spec.id}: ${found.length} files, indexing first ${cap}`
      );
      found = found.slice(0, cap);
    }
    for (const filePath of found) {
      try {
        const data = await fs.promises.readFile(filePath);
        const st = await fs.promises.stat(filePath, { bigint: true });
        files.push({
          path: indexPathFor(filePath, projectRoot),
          description: descriptionFor(filePath, data.toString('utf8')),
          sourceId: spec.id,
          size: Number(st.size),
          mtimeNs: st.mtimeNs,
          sha256: crypto.createHash('sha256').update(data).digest('hex'),
        });
      } catch (err) {
        warnings.push(
          `source ${spec.id}: skipped ${filePath}: ${errorText(err)}`
        );
      }
    }
  }
  return { files, warnings };
}

export function renderIndex(files: CatalogFile[], grouped: boolean): string {
  const lines = [
    '# Index',
    '',
    'Generated by Refresh index. Do not hand-edit the tables; add a',
    "`description:` field in each source file's YAML frontmatter instead.",
    '',
  ];
  if (files.length === 0) {
    lines.push(
      '| Path | Description |',
      '| --- | --- |',
      '| _(no source markdown)_ | Add notes under this project, then Refresh index. |',
      ''
    );
    return lines.join('\n');
  }
  if (!grouped) {
    lines.push('| Path | Description |', '| --- | --- |');
    for (const item of files) {
      lines.push(`| \`${item.path}\` | ${item.description.replace(/\|/g, '\\|')} |`);
    }
    lines.push('');
    return lines.join('\n');
  }
  const order: string[] = [];
  const bySource = new Map<string, CatalogFile[]>();
  for (const item of files) {
    if (!bySource.has(item.sourceId)) {
      bySource.set(item.sourceId, []);
      order.push(item.sourceId);
    }
    bySource.get(item.sourceId)?.push(item);
  }
  for (const sid of order) {
    const rows = bySource.get(sid) ?? [];
    lines.push(`## ${sid}`, '', '| Path | Description |', '| --- | --- |');
    for (const item of rows) {
      lines.push(`| \`${item.path}\` | ${item.description.replace(/\|/g, '\\|')} |`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

function ensureDirectory(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

export function writeSourcesYamlToHub(
  projectRoot: string,
  sources: HermesSourceSpec[]
): void {
  ensureDirectory(projectRoot);
  fs.writeFileSync(path.join(projectRoot, SOURCES_NAME), serializeSourcesYaml(sources), 'utf8');
}

const indexWrites = new Map<string, Promise<string[]>>();

/** `"mtime_ns": "<digits>"` as JSON.stringify writes the string form. */
const MTIME_NS_STRING = /("mtime_ns": )"(\d+)"/g;
/** `"mtime_ns": <digits>` in a manifest, quoted before parsing so no digit is lost. */
const MTIME_NS_NUMBER = /("mtime_ns"\s*:\s*)(-?\d+)/g;

/**
 * Regenerate INDEX.md and its manifest. A second call for the same hub while one is running
 * gets that run's result instead of starting another, so two writes never interleave.
 */
export function writeIndex(
  projectRoot: string,
  sources: HermesSourceSpec[],
  grouped: boolean
): Promise<string[]> {
  const key = path.resolve(projectRoot);
  const running = indexWrites.get(key);
  if (running) return running;
  const run = writeIndexNow(projectRoot, sources, grouped).finally(() => {
    indexWrites.delete(key);
  });
  indexWrites.set(key, run);
  return run;
}

export type IndexKind = 'generated' | 'hand-written' | 'none';

/** The second line of each placeholder INDEX.md the stack's project template shipped. */
const OLD_TEMPLATE_LINES = new Set([
  'Run from the repo root after you add or change source files or `sources.yaml`:',
  'Run from the repo root after you add or change source markdown:',
]);

function isOldTemplateIndex(indexPath: string): boolean {
  try {
    const lines = fs.readFileSync(indexPath, 'utf8').split(/\r?\n/).slice(0, 3);
    return lines.length === 3 && lines[0] === '# Index' && OLD_TEMPLATE_LINES.has(lines[2] ?? '');
  } catch {
    return false;
  }
}

/**
 * Who owns a project's INDEX.md, by the stack's rule (`index_kind`). A manifest means the
 * indexer wrote it. An INDEX.md without one is the user's own, never checked or rewritten,
 * except the stack template's old placeholder. A sources.yaml with no INDEX.md yet asks for
 * a generated one.
 */
export function indexKind(projectRoot: string): IndexKind {
  if (fs.existsSync(path.join(projectRoot, MANIFEST_NAME))) return 'generated';
  const indexPath = path.join(projectRoot, INDEX_NAME);
  if (fs.existsSync(indexPath)) {
    return isOldTemplateIndex(indexPath) ? 'generated' : 'hand-written';
  }
  if (fs.existsSync(path.join(projectRoot, SOURCES_NAME))) return 'generated';
  return 'none';
}

export class HandWrittenIndexError extends Error {
  constructor() {
    super(
      'INDEX.md in this project was written by hand, so Refresh index leaves it alone. ' +
        'Rename or delete it to get a generated index.'
    );
    this.name = 'HandWrittenIndexError';
  }
}

async function writeIndexNow(
  projectRoot: string,
  sources: HermesSourceSpec[],
  grouped: boolean
): Promise<string[]> {
  if (indexKind(projectRoot) === 'hand-written') throw new HandWrittenIndexError();
  await fs.promises.mkdir(projectRoot, { recursive: true });
  const { files, warnings } = await buildCatalog(projectRoot, sources);
  const manifest = {
    version: MANIFEST_VERSION,
    files: files.map((item) => ({
      path: item.path,
      source_id: item.sourceId,
      size: item.size,
      mtime_ns: item.mtimeNs.toString(),
      sha256: item.sha256,
    })),
  };
  await writeFileAtomic(path.join(projectRoot, INDEX_NAME), renderIndex(files, grouped));
  // mtime_ns goes out as a bare integer with every digit, the way Python writes it.
  await writeFileAtomic(
    path.join(projectRoot, MANIFEST_NAME),
    `${JSON.stringify(manifest, null, 2).replace(MTIME_NS_STRING, '$1$2')}\n`
  );
  return warnings;
}

function hashFile(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(filePath)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject);
  });
}

/**
 * Whether INDEX.md and its manifest still match the source files, without blocking the main
 * process. It lists the same files buildCatalog would and stats each one; a file whose size
 * and mtime match the manifest is taken as unchanged and never read. Only a file whose size
 * matches but whose mtime moved is hashed (streamed), so a touch without an edit stays fresh.
 */
export async function catalogIsFresh(
  projectRoot: string,
  sources: HermesSourceSpec[],
  cap = INDEX_CAP_PER_SOURCE
): Promise<boolean> {
  const manifestPath = path.join(projectRoot, MANIFEST_NAME);
  const indexPath = path.join(projectRoot, INDEX_NAME);
  let payload: unknown;
  try {
    await fs.promises.access(indexPath);
    payload = JSON.parse(
      (await fs.promises.readFile(manifestPath, 'utf8')).replace(MTIME_NS_NUMBER, '$1"$2"')
    );
  } catch {
    return false;
  }
  const recorded =
    payload && typeof payload === 'object'
      ? (payload as { files?: unknown }).files
      : undefined;
  if (!Array.isArray(recorded)) return false;
  const byPath = new Map<string, Record<string, unknown>>();
  for (const item of recorded) {
    if (!item || typeof item !== 'object') return false;
    const row = item as Record<string, unknown>;
    if (typeof row.path !== 'string') return false;
    byPath.set(row.path, row);
  }

  let seen = 0;
  for (const spec of sources) {
    let sourceRoot: string;
    try {
      sourceRoot = resolveSourceRoot(projectRoot, spec);
    } catch {
      continue;
    }
    let found = await iterSourceFiles(sourceRoot, spec);
    if (cap && found.length > cap) found = found.slice(0, cap);
    for (const filePath of found) {
      const row = byPath.get(indexPathFor(filePath, projectRoot));
      if (!row) return false;
      let st: fs.BigIntStats;
      try {
        st = await fs.promises.stat(filePath, { bigint: true });
      } catch {
        // buildCatalog skips files it cannot read; the manifest lists this one, so it moved.
        return false;
      }
      seen += 1;
      if (row.size !== Number(st.size)) return false;
      if (typeof row.mtime_ns === 'string' && BigInt(row.mtime_ns) === st.mtimeNs) continue;
      try {
        if ((await hashFile(filePath)) !== row.sha256) return false;
      } catch {
        return false;
      }
    }
  }
  return seen === byPath.size && seen === recorded.length;
}

export function visibilityForSource(
  spec: HermesSourceSpec,
  hostPath: string,
  hubPath: string,
  mounts: MountRoots
): HermesSourceVisibility {
  if (spec.path === '.' || samePath(hostPath, hubPath)) return 'hub';
  if (mounts.contextRoots.some((root) => isPathUnder(hostPath, root))) {
    return 'readonly';
  }
  if (mounts.codingRoots.some((root) => isPathUnder(hostPath, root))) {
    return 'writable';
  }
  return 'unmounted';
}

export type AddFolderRefuseReason =
  | 'home'
  | 'root'
  | 'hub'
  | 'library-project'
  | 'under-hub';

export function refuseAddFolderReason(
  hostPath: string,
  options: {
    home: string;
    hubPath: string;
    otherProjectHostPaths: string[];
    libraryProjectsRoot?: string;
  }
): AddFolderRefuseReason | null {
  const resolved = path.resolve(hostPath);
  if (resolved === path.resolve('/') || hostPath === '/') return 'root';
  if (samePath(resolved, options.home)) return 'home';
  if (samePath(resolved, options.hubPath) || isPathUnder(resolved, options.hubPath)) {
    return samePath(resolved, options.hubPath) ? 'hub' : 'under-hub';
  }
  for (const other of options.otherProjectHostPaths) {
    if (samePath(resolved, other) || isPathUnder(resolved, other)) {
      return 'library-project';
    }
  }
  if (options.libraryProjectsRoot) {
    const lib = path.resolve(options.libraryProjectsRoot);
    if (path.dirname(resolved) === lib) return 'library-project';
  }
  return null;
}

export function refuseMessage(reason: AddFolderRefuseReason): string {
  switch (reason) {
    case 'home':
      return 'Never mount the home folder.';
    case 'root':
      return 'Never mount the filesystem root.';
    case 'hub':
      return 'This is the hub. Extra sources must be a different folder.';
    case 'under-hub':
      return 'That folder is already inside the hub.';
    case 'library-project':
      return 'That folder is another library project. Open it instead.';
  }
}

export function slugifySourceId(name: string, existing: string[]): string {
  return uniqueSlug(slugify(name, { max: 48, fallback: 'source' }), existing);
}

export function rowsForSources(
  sources: HermesSourceSpec[],
  projectRoot: string,
  mounts: MountRoots
): HermesSourceRow[] {
  return sources.map((spec) => {
    let hostPath = projectRoot;
    try {
      hostPath = resolveSourceRoot(projectRoot, spec);
    } catch {
      // A missing folder outside the project still shows where it should be.
      if (isOutsideSource(spec)) hostPath = sourceHostPath(projectRoot, spec);
    }
    return {
      id: spec.id,
      path: spec.path,
      hostPath,
      retrieval: spec.retrieval,
      visibility: visibilityForSource(spec, hostPath, projectRoot, mounts),
      isHub: spec.path === '.' || samePath(hostPath, projectRoot),
    };
  });
}

export function buildNextStep(
  rows: HermesSourceRow[],
  stale: boolean
): HermesSourceNextStep | undefined {
  const extras = rows.filter((row) => !row.isHub);
  if (extras.length === 0) return undefined;
  const unmounted = extras.find((row) => row.visibility === 'unmounted');
  if (unmounted) {
    return {
      tone: 'deny',
      title: `${unmounted.id} isn’t visible yet.`,
      body: 'Remount from this screen, then Refresh index.',
    };
  }
  const writable = extras.find((row) => row.visibility === 'writable');
  if (writable) {
    return {
      tone: 'warn',
      title: 'This extra folder is writable.',
      body: 'It sits under a coding root. Prefer a dedicated read-only notes folder.',
    };
  }
  if (stale) {
    return {
      tone: 'ok',
      title: 'Index is behind the files.',
      body: `Refresh rewrites INDEX.md from ${THIS_HOST}.`,
    };
  }
  return undefined;
}

