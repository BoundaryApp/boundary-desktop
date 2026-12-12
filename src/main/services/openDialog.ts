import { dialog, type BrowserWindow, type OpenDialogOptions } from 'electron';
import { dialogStartFolder, rememberDialogPick } from './dialogFolders';

export interface PickPathsOptions {
  /** Store the first pick as the next dialog's start folder. Default true. */
  remember?: boolean;
}

/**
 * Show an open dialog over `win`, or on its own when there is none. It starts in
 * `dialogStartFolder()` unless the options give a `defaultPath`. Resolves to the picked paths,
 * or null when the dialog was canceled or returned nothing. The first pick is remembered as
 * the next dialog's start folder unless `remember` is false.
 */
export async function pickPaths(
  win: BrowserWindow | null | undefined,
  options: OpenDialogOptions,
  { remember = true }: PickPathsOptions = {}
): Promise<string[] | null> {
  const withStart: OpenDialogOptions = { ...options, defaultPath: options.defaultPath ?? dialogStartFolder() };
  const picked = win ? await dialog.showOpenDialog(win, withStart) : await dialog.showOpenDialog(withStart);
  if (picked.canceled || picked.filePaths.length === 0) return null;
  if (remember) rememberDialogPick(picked.filePaths[0]);
  return picked.filePaths;
}
