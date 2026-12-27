import fs from 'node:fs';
import path from 'node:path';
import { isPathUnder } from '../../hostPaths';
import { shell } from 'electron';
import type { IpcResult } from '../../../../shared/ipc/result';
import { errorText } from '../../../../shared/utils/errorText';
import { persistDebugLog } from '../../../persistDebugLog';
import type {
  HermesProjectFileOpenPayload,
  HermesProjectFilePreview,
  HermesProjectFileReadPayload,
  HermesProjectFileReadResult,
  HermesProjectFolderEntry,
  HermesProjectFolderPayload,
  HermesProjectFolderResult,
  HermesProjectFileSearchMatch,
  HermesProjectFileSearchPayload,
  HermesProjectFileSearchResult,
} from '../../../../shared/types/hermesProjectTypes';
import { hostFolderProject } from './hostFolderProject';
import { loadSources, sourceFolderRoot } from './projectSourcesModel';
import { fileManagerName } from '../../../../shared/hostRunLabel';
import { APP_NAME } from '../../../../shared/buildIdentity';

/** The most entries one listing returns; the panel shows 40 at a time, so this is a guard. */
const FOLDER_LISTING_LIMIT = 2000;

/** Left out of a listing unless asked for (ADR 0078 §4). */
export function isHiddenEntry(name: string): boolean {
  return name.startsWith('.') || name === 'node_modules';
}

/** Files macOS runs rather than shows; opening one from the panel could start a program. */
const LAUNCH_EXTENSIONS = new Set([
  '.app', '.command', '.tool', '.terminal', '.fileloc', '.scpt', '.scptd', '.applescript',
  '.workflow', '.pkg', '.mpkg', '.sh', '.inetloc', '.webloc',
]);

/** As the renderer's button names it. */
const FILE_MANAGER = fileManagerName(
  process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'windows' : 'other'
);

/** Why a file isn't opened from the panel, or null when it can be. */
export function openRefusal(name: string, stat: fs.Stats): string | null {
  if (!stat.isFile()) return `${name} isn't a file.`;
  if (LAUNCH_EXTENSIONS.has(path.extname(name).toLowerCase()) || (stat.mode & 0o111) !== 0) {
    return `${name} could run a program, so ${APP_NAME} doesn't open it. Use Show in ${FILE_MANAGER}.`;
  }
  return null;
}

/**
 * The real path of `relPath` under `root`, or an error when it leaves the folder, directly or
 * through a symbolic link.
 */
export function resolveInsideFolder(
  root: string,
  relPath: string
): { path: string; error?: undefined } | { path?: undefined; error: string } {
  if (path.isAbsolute(relPath)) return { error: 'Path must be inside the folder.' };
  const joined = path.resolve(root, relPath);
  if (!isPathUnder(joined, root)) return { error: 'Path must be inside the folder.' };
  let realRoot: string;
  let real: string;
  try {
    realRoot = fs.realpathSync(root);
    real = fs.realpathSync(joined);
  } catch {
    return { error: `Not found: ${relPath || path.basename(root)}` };
  }
  if (!isPathUnder(real, realRoot)) return { error: 'Path must be inside the folder.' };
  return { path: real };
}

const nameOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** One level of `relPath` under `root`: subfolders first, then files, each by name. */
export async function listFolderLevel(
  root: string,
  relPath: string,
  options: { includeHidden?: boolean; limit?: number } = {}
): Promise<HermesProjectFolderResult> {
  const resolved = resolveInsideFolder(root, relPath);
  if (resolved.error !== undefined) return { success: false, error: resolved.error };
  let dirents: fs.Dirent[];
  try {
    dirents = await fs.promises.readdir(resolved.path, { withFileTypes: true });
  } catch (error) {
    return { success: false, error: errorText(error, 'This folder could not be listed.') };
  }
  let hidden = 0;
  const shown = dirents.filter((d) => {
    if (options.includeHidden || !isHiddenEntry(d.name)) return true;
    hidden += 1;
    return false;
  });
  const entries = await Promise.all(
    shown.map(async (d): Promise<HermesProjectFolderEntry> => {
      try {
        // stat follows links, so a link to a folder lists as a folder.
        const stat = await fs.promises.stat(path.join(resolved.path, d.name));
        return { name: d.name, kind: stat.isDirectory() ? 'dir' : 'file', modifiedMs: stat.mtimeMs };
      } catch {
        return { name: d.name, kind: d.isDirectory() ? 'dir' : 'file', modifiedMs: null };
      }
    })
  );
  entries.sort((a, b) =>
    a.kind === b.kind ? nameOrder.compare(a.name, b.name) : a.kind === 'dir' ? -1 : 1
  );
  const limit = options.limit ?? FOLDER_LISTING_LIMIT;
  return {
    success: true,
    entries: entries.slice(0, limit),
    hidden,
    truncated: entries.length > limit,
  };
}

function projectSourceRoot(
  projectId: string,
  sourceId: string
): { root: string; error?: undefined } | { root?: undefined; error: string } {
  const { project, error } = hostFolderProject(projectId);
  if (!project) return { error };
  try {
    return { root: sourceFolderRoot(project.hostPath, sourceId) };
  } catch (err) {
    return { error: errorText(err, 'This folder is not in the project.') };
  }
}

export async function listHermesProjectFolder(
  payload: HermesProjectFolderPayload
): Promise<HermesProjectFolderResult> {
  const { root, error } = projectSourceRoot(payload.projectId, payload.sourceId);
  if (root === undefined) return { success: false, error };
  return listFolderLevel(root, payload.relPath, { includeHidden: payload.includeHidden });
}

/** The real path of a file in a project source, checked to stay inside it. */
function projectFilePath(payload: {
  projectId: string;
  sourceId: string;
  relPath: string;
}): { path: string; error?: undefined } | { path?: undefined; error: string } {
  const { root, error } = projectSourceRoot(payload.projectId, payload.sourceId);
  if (root === undefined) return { error };
  return resolveInsideFolder(root, payload.relPath);
}

/**
 * Open in the default app, or Show in Finder. Each call logs one metadata-only line: whether it
 * revealed, the extension, what refused it (`path` outside the folder, `kind` such as an app or
 * script) and whether macOS opened it. Never the name or the path.
 */
export async function openHermesProjectFile(payload: HermesProjectFileOpenPayload): Promise<IpcResult> {
  const reveal = Boolean(payload.reveal);
  const ext = path.extname(payload.relPath).toLowerCase();
  const note = (refused: 'path' | 'kind' | null, opened: boolean): void =>
    persistDebugLog('project-files', 'file open', { reveal, ext, refused, opened });
  const resolved = projectFilePath(payload);
  if (resolved.error !== undefined) {
    note('path', false);
    return { success: false, error: resolved.error };
  }
  if (reveal) {
    shell.showItemInFolder(resolved.path);
    note(null, true);
    return { success: true };
  }
  const refusal = openRefusal(path.basename(resolved.path), await fs.promises.stat(resolved.path));
  if (refusal) {
    note('kind', false);
    return { success: false, error: refusal };
  }
  const openError = await shell.openPath(resolved.path);
  note(null, !openError);
  return openError ? { success: false, error: openError } : { success: true };
}

/** The most text the preview reads (ADR 0078 §6). */
export const TEXT_PREVIEW_CAP = 1024 * 1024;
/** The largest image the preview shows; it travels to the renderer as a data URL. */
const IMAGE_PREVIEW_CAP = 8 * 1024 * 1024;

const IMAGE_TYPES: Record<string, { mime: string; label: string }> = {
  '.png': { mime: 'image/png', label: 'PNG image' },
  '.jpg': { mime: 'image/jpeg', label: 'JPEG image' },
  '.jpeg': { mime: 'image/jpeg', label: 'JPEG image' },
  '.gif': { mime: 'image/gif', label: 'GIF image' },
  '.webp': { mime: 'image/webp', label: 'WebP image' },
  '.svg': { mime: 'image/svg+xml', label: 'SVG image' },
};

const MARKDOWN_EXTENSIONS = new Set(['.md', '.markdown']);

const KIND_LABELS: Record<string, string> = {
  '.md': 'Markdown',
  '.markdown': 'Markdown',
  '.txt': 'Plain text',
  '.pdf': 'PDF document',
  '.csv': 'CSV',
  '.json': 'JSON',
  '.html': 'HTML',
  '.zip': 'ZIP archive',
  '.docx': 'Word document',
  '.xlsx': 'Excel workbook',
  '.pptx': 'PowerPoint presentation',
};

/** A short kind for the preview header, from the extension. */
export function fileKindLabel(name: string): string {
  const ext = path.extname(name).toLowerCase();
  const known = IMAGE_TYPES[ext]?.label ?? KIND_LABELS[ext];
  if (known) return known;
  return ext ? `${ext.slice(1).toUpperCase()} file` : 'File';
}

/** UTF-8 text with no NUL byte, or null when the bytes look binary. */
function textOf(bytes: Buffer): string | null {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Reads a file at a real path for the preview. It reads through one handle and at most a cap
 * plus one byte, so a file that grows after the size check can't push past the cap.
 */
export async function readFilePreview(realPath: string): Promise<HermesProjectFileReadResult> {
  const name = path.basename(realPath);
  const ext = path.extname(name).toLowerCase();
  const image = IMAGE_TYPES[ext];
  const cap = image ? IMAGE_PREVIEW_CAP : TEXT_PREVIEW_CAP;
  let handle: fs.promises.FileHandle;
  try {
    // Opening a named pipe for reading waits for a writer, so only regular files are opened,
    // and without blocking or following a link swapped in since the path was resolved.
    if (!(await fs.promises.stat(realPath)).isFile()) return { success: false, error: `${name} isn't a file.` };
    const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = fs.constants;
    handle = await fs.promises.open(realPath, O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
  } catch (error) {
    return { success: false, error: errorText(error, `${name} could not be read.`) };
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return { success: false, error: `${name} isn't a file.` };
    const base = { name, size: stat.size, kindLabel: fileKindLabel(name), modifiedMs: stat.mtimeMs };
    // One byte past the size (or the cap) shows a file that grew while it was read.
    const buffer = Buffer.alloc(Math.min(stat.size, cap) + 1);
    let read = 0;
    while (read < buffer.length) {
      const { bytesRead } = await handle.read(buffer, read, buffer.length - read, read);
      if (bytesRead === 0) break;
      read += bytesRead;
    }
    let preview: HermesProjectFilePreview | null = null;
    let note: string | undefined;
    if (read > cap) {
      note = `Too large to preview (over ${cap / (1024 * 1024)} MB).`;
    } else if (read > stat.size) {
      return { success: false, error: `${name} changed while it was read. Try again.` };
    } else {
      const bytes = buffer.subarray(0, read);
      if (image) {
        preview = { kind: 'image', dataUrl: `data:${image.mime};base64,${bytes.toString('base64')}` };
      } else {
        const text = textOf(bytes);
        if (text !== null) preview = { kind: MARKDOWN_EXTENSIONS.has(ext) ? 'markdown' : 'text', text };
      }
    }
    // Metadata only: the name and the contents stay out of the log.
    persistDebugLog('project-files', 'file read', {
      ext,
      bytes: read,
      preview: preview?.kind ?? (note ? 'too-large' : 'none'),
    });
    return { success: true, ...base, preview, ...(note ? { note } : {}) };
  } catch (error) {
    return { success: false, error: errorText(error, `${name} could not be read.`) };
  } finally {
    await handle.close();
  }
}

export async function readHermesProjectFile(
  payload: HermesProjectFileReadPayload
): Promise<HermesProjectFileReadResult> {
  const resolved = projectFilePath(payload);
  if (resolved.error !== undefined) return { success: false, error: resolved.error };
  return readFilePreview(resolved.path);
}

/** Entries a name search looks at in each of a project's folders before it stops there. */
const SEARCH_ENTRY_CAP = 20000;
/** How long one search may walk before it returns what it found; a stalled mount can't hold it. */
const SEARCH_TIME_BUDGET_MS = 2000;
/** Matches a name search returns (ADR 0078 §5). */
const SEARCH_RESULT_LIMIT = 12;

/** How well a file name matches: 0 is the name itself, then a prefix, a word start, anywhere. */
function matchRank(name: string, query: string): number | null {
  const lower = name.toLowerCase();
  const at = lower.indexOf(query);
  if (at < 0) return null;
  const ext = path.extname(lower);
  if (lower === query || (ext && lower.slice(0, -ext.length) === query)) return 0;
  if (at === 0) return 1;
  for (let i = at; i >= 0; i = lower.indexOf(query, i + 1)) {
    if (!/[a-z0-9]/.test(lower[i - 1])) return 2;
  }
  return 3;
}

interface SearchRoot {
  sourceId: string;
  root: string;
}

interface RankedMatch extends HermesProjectFileSearchMatch {
  rank: number;
  depth: number;
  order: number;
}

/**
 * Files whose names contain `query` (case ignored) under each root, best first. It walks each
 * root breadth first, skips hidden entries and `node_modules` as the listing does, follows links
 * only when their real path stays inside the root (after the folder's own entries, so a folder
 * keeps its real path), and stops after `cap` entries in each root or once `budgetMs` has passed.
 */
export async function searchFolderNames(
  roots: SearchRoot[],
  query: string,
  options: { cap?: number; limit?: number; budgetMs?: number; now?: () => number } = {}
): Promise<{ matches: HermesProjectFileSearchMatch[]; total: number; truncated: boolean }> {
  const needle = query.trim().toLowerCase();
  const cap = options.cap ?? SEARCH_ENTRY_CAP;
  const limit = options.limit ?? SEARCH_RESULT_LIMIT;
  const now = options.now ?? Date.now;
  const deadline = now() + (options.budgetMs ?? SEARCH_TIME_BUDGET_MS);
  const found: RankedMatch[] = [];
  let truncated = false;
  if (!needle) return { matches: [], total: 0, truncated };
  walk: for (const [order, { sourceId, root }] of roots.entries()) {
    let visited = 0;
    let realRoot: string;
    try {
      realRoot = await fs.promises.realpath(root);
    } catch {
      continue;
    }
    const seen = new Set<string>([realRoot]);
    const queue: Array<{ real: string; rel: string }> = [{ real: realRoot, rel: '' }];
    for (let next = queue.shift(); next; next = queue.shift()) {
      if (now() > deadline) {
        truncated = true;
        break walk;
      }
      let dirents: fs.Dirent[];
      try {
        dirents = await fs.promises.readdir(next.real, { withFileTypes: true });
      } catch {
        continue;
      }
      // Links last, so a folder reached both ways is listed under its real path.
      dirents.sort(
        (a, b) =>
          Number(a.isSymbolicLink()) - Number(b.isSymbolicLink()) || nameOrder.compare(a.name, b.name)
      );
      for (const d of dirents) {
        if (isHiddenEntry(d.name)) continue;
        if (visited >= cap) {
          truncated = true;
          continue walk;
        }
        visited += 1;
        const rel = next.rel ? `${next.rel}/${d.name}` : d.name;
        let real = path.join(next.real, d.name);
        let isDir = d.isDirectory();
        let isFile = d.isFile();
        if (d.isSymbolicLink()) {
          try {
            real = await fs.promises.realpath(real);
            if (!isPathUnder(real, realRoot)) continue;
            const stat = await fs.promises.stat(real);
            isDir = stat.isDirectory();
            isFile = stat.isFile();
          } catch {
            continue;
          }
        }
        if (isDir) {
          // A link back up the tree would loop.
          if (!seen.has(real)) {
            seen.add(real);
            queue.push({ real, rel });
          }
          continue;
        }
        if (!isFile) continue;
        const rank = matchRank(d.name, needle);
        if (rank === null) continue;
        found.push({ sourceId, relPath: rel, modifiedMs: null, rank, depth: rel.split('/').length, order });
      }
    }
  }
  found.sort(
    (a, b) =>
      a.rank - b.rank ||
      a.depth - b.depth ||
      a.relPath.length - b.relPath.length ||
      nameOrder.compare(a.relPath, b.relPath) ||
      a.order - b.order
  );
  const top = found.slice(0, limit);
  const rootOf = new Map(roots.map((r) => [r.sourceId, r.root]));
  const matches = await Promise.all(
    top.map(async ({ sourceId, relPath }): Promise<HermesProjectFileSearchMatch> => {
      let modifiedMs: number | null = null;
      try {
        modifiedMs = (await fs.promises.stat(path.join(rootOf.get(sourceId) ?? '', relPath))).mtimeMs;
      } catch {
        // Gone since the walk: the row still shows, without a time.
      }
      return { sourceId, relPath, modifiedMs };
    })
  );
  return { matches, total: found.length, truncated };
}

/** Name search over every folder of a project that is on this Mac (ADR 0078 §5). */
export async function searchHermesProjectFiles(
  payload: HermesProjectFileSearchPayload
): Promise<HermesProjectFileSearchResult> {
  const { project, error } = hostFolderProject(payload.projectId);
  if (!project) return { success: false, error };
  const roots: SearchRoot[] = [];
  try {
    for (const spec of loadSources(project.hostPath).sources) {
      try {
        roots.push({ sourceId: spec.id, root: sourceFolderRoot(project.hostPath, spec.id) });
      } catch {
        // A folder that moved or isn't a folder has nothing to search; its row says so.
      }
    }
  } catch (err) {
    return { success: false, error: errorText(err, "This project's folders could not be read.") };
  }
  const started = Date.now();
  const result = await searchFolderNames(roots, payload.query);
  // Metadata only: the query and the names stay out of the log.
  persistDebugLog('project-files', 'name search', {
    queryLength: payload.query.trim().length,
    folders: roots.length,
    total: result.total,
    truncated: result.truncated,
    ms: Date.now() - started,
  });
  return { success: true, ...result };
}
