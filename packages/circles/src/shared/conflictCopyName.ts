/**
 * How a shared folder names the copy it keeps when two edits cross (ADR 0049 §7), and how the
 * original's name is read back from it.
 */

/**
 * The path of the copy kept when a change crosses another (ADR 0049 §7). Every peer runs this
 * while applying folder operations, so what it returns may not change (ADR 0038).
 */
export function conflictPath(path: string, name: string, attempt: number): string {
  const slash = path.lastIndexOf('/');
  const dir = path.slice(0, slash + 1);
  const file = path.slice(slash + 1);
  const dot = file.lastIndexOf('.');
  // A leading dot starts a hidden file's name, not an extension.
  const [stem, ext] = dot > 0 ? [file.slice(0, dot), file.slice(dot)] : [file, ''];
  const who = name.replace(/[/\\]/g, ' ').trim();
  return `${dir}${stem} (conflict, ${who}${attempt > 1 ? ` ${attempt}` : ''})${ext}`;
}

/** The last marker in a file's name, up to a bracket that only an extension follows. */
const LAST_MARKER = /^(.*) \(conflict, .*?\)(\.[^.]*)?$/s;

/**
 * The path a conflict copy was made from, read from its name: the last marker is taken out, so a
 * copy of a conflict copy gives the first copy. A path without a marker comes back as it is.
 *
 * Two kinds of member name can't be told apart from the file's own, and give a wrong answer: one
 * that holds " (conflict, " itself, and, on a file with no extension, one with ")." and no later
 * dot. Use the history's `conflictOf` where it is at hand.
 */
export function conflictOriginal(path: string): string {
  const slash = path.lastIndexOf('/');
  const file = path.slice(slash + 1);
  return path.slice(0, slash + 1) + file.replace(LAST_MARKER, (_all, stem: string, ext = '') => `${stem}${ext}`);
}
