import { createStoredValue } from '../../lib/valueStore';

// The Project tab's "You opened" group (ADR 0078 §3): files the user previewed, opened or added
// to a message from the panel, per project, and the view the user picked there. Only the renderer
// reads them, so they live in this Mac's local storage, like the inspector's open state.

export const OPENED_FILES_STORAGE_KEY = 'boundary:project-opened-files';

/** Files kept per project. */
export const OPENED_FILES_KEPT = 5;

export interface OpenedFile {
  sourceId: string;
  relPath: string;
  /** When it was last opened, in ms since the epoch. */
  at: number;
}

type OpenedByProject = Record<string, OpenedFile[]>;

function isOpenedFile(value: unknown): value is OpenedFile {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  return typeof row.sourceId === 'string' && typeof row.relPath === 'string' && typeof row.at === 'number';
}

function isOpenedByProject(value: unknown): value is OpenedByProject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.values(value).every((rows) => Array.isArray(rows) && rows.every(isOpenedFile));
}

const openedFiles = createStoredValue<OpenedByProject>(OPENED_FILES_STORAGE_KEY, {}, isOpenedByProject);

const NONE: OpenedFile[] = [];

/** The project's opened files, newest first. */
export function useOpenedFiles(projectId: string | null): OpenedFile[] {
  const all = openedFiles.use();
  return (projectId ? all[projectId] : undefined) ?? NONE;
}

/** Puts a file at the top of the project's list, keeping the newest five. */
export function noteOpenedFile(projectId: string, sourceId: string, relPath: string, at = Date.now()): void {
  const all = openedFiles.get();
  const rest = (all[projectId] ?? []).filter((row) => row.sourceId !== sourceId || row.relPath !== relPath);
  openedFiles.set({ ...all, [projectId]: [{ sourceId, relPath, at }, ...rest].slice(0, OPENED_FILES_KEPT) });
}

/** @internal Vitest only: read storage again on next use. */
export function resetOpenedFilesForTests(): void {
  openedFiles.reset();
}

export type FilesView = 'recent' | 'all';

const VIEWS_STORAGE_KEY = 'boundary:project-files-view';

const viewChoices = createStoredValue<Record<string, FilesView>>(
  VIEWS_STORAGE_KEY,
  {},
  (value): value is Record<string, FilesView> =>
    Boolean(value) &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.values(value as object).every((view) => view === 'recent' || view === 'all')
);

/** The view the user picked for the project's Files (ADR 0078 §2), or null while they haven't. */
export function useFilesViewChoice(projectId: string | null): FilesView | null {
  const all = viewChoices.use();
  return (projectId ? all[projectId] : undefined) ?? null;
}

export function chooseFilesView(projectId: string, view: FilesView): void {
  const all = viewChoices.get();
  if (all[projectId] !== view) viewChoices.set({ ...all, [projectId]: view });
}

/** @internal Vitest only. */
export function resetFilesViewChoicesForTests(): void {
  window.localStorage.removeItem(VIEWS_STORAGE_KEY);
  viewChoices.reset();
}
