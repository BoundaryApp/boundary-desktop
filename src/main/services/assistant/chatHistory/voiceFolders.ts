import fs from 'node:fs';
import path from 'node:path';
import type { WritingVoiceRecord } from '../../../../shared/types/writingVoices';
import type { StackFiles } from '../../stackHost/types';
import { listWritingVoiceFiles, writingVoiceRel } from '../writingVoices/writingVoicePaths';

// Writing voice folders in an export (ADR 0070 §3). Each voice `boundary.json` lists has its
// `voice/<id>` folder from user content (samples, guide) copied to `voices/<id>/` in the export, so
// an import that adds the voice can put the folder back. Every file there is text: samples are
// `.md`/`.txt`-type files and the guide is Markdown.

/** `voices`, beside `boundary.json` in an export folder. */
const EXPORT_VOICES_DIR = 'voices';

/** Ids come from `boundary.json`, which an import doesn't trust; one must be a plain folder name. */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/**
 * Copies each voice's `voice/<id>` folder into `<folder>/voices/<id>/`, skipping dotfiles as
 * the samples list does. A voice with no folder in user content is counted in `missing`.
 */
export async function exportVoiceFolders(
  files: StackFiles,
  folder: string,
  voices: WritingVoiceRecord[]
): Promise<{ copied: number; missing: number }> {
  let copied = 0;
  let missing = 0;
  for (const voice of voices) {
    if (!SAFE_ID.test(voice.id)) continue;
    const rel = writingVoiceRel(voice.id);
    let entries: Array<{ rel: string }>;
    try {
      entries = await listWritingVoiceFiles(files, rel);
    } catch {
      missing += 1;
      continue;
    }
    const dest = path.join(folder, EXPORT_VOICES_DIR, voice.id);
    await fs.promises.mkdir(dest, { recursive: true, mode: 0o700 });
    for (const entry of entries) {
      const text = await files.readText('userContent', path.posix.join(rel, entry.rel));
      if (text === null) continue;
      const out = path.join(dest, ...entry.rel.split('/'));
      await fs.promises.mkdir(path.dirname(out), { recursive: true, mode: 0o700 });
      await fs.promises.writeFile(out, text, { mode: 0o600, flag: 'wx' });
    }
    copied += 1;
  }
  return { copied, missing };
}

export type VoiceFolderRestore = 'copied' | 'exists' | 'missing';

/** Regular files under `dir`, relative to it with `/`, skipping dotfiles and links. */
async function exportedFiles(dir: string, rel = ''): Promise<string[]> {
  const out: string[] = [];
  const entries = await fs.promises.readdir(path.join(dir, rel), { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...(await exportedFiles(dir, childRel)));
    else if (entry.isFile()) out.push(childRel);
  }
  return out;
}

/**
 * Puts `<folder>/voices/<id>/` back as `voice/<id>` in user content. A voice whose folder this
 * stack already has is left alone (`exists`), and an export without the folder gives `missing`.
 */
export async function restoreVoiceFolder(files: StackFiles, folder: string, id: string): Promise<VoiceFolderRestore> {
  if (!SAFE_ID.test(id)) return 'missing';
  const rel = writingVoiceRel(id);
  if (await files.exists('userContent', rel)) return 'exists';
  const source = path.join(folder, EXPORT_VOICES_DIR, id);
  let names: string[];
  try {
    if (!(await fs.promises.lstat(source)).isDirectory()) return 'missing';
    names = await exportedFiles(source);
  } catch {
    return 'missing';
  }
  for (const name of names) {
    const text = await fs.promises.readFile(path.join(source, ...name.split('/')), 'utf8');
    await files.writeText('userContent', path.posix.join(rel, name), text);
  }
  return 'copied';
}
