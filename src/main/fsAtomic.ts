import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export interface WriteFileAtomicOptions {
  /** Mode for the file, applied with chmod so umask can't widen it. */
  mode?: number;
  /** Keep an existing file's mode; `mode` then applies only to a new file. */
  keepMode?: boolean;
}

/**
 * Replaces `file` in one step, so a reader sees the old contents or the new, never part of
 * either. The data goes to a hidden temp file beside it, created exclusively (`wx`, so never
 * through a file or symlink already at that name), then renamed over it. The temp file is
 * removed on any failure. The folder must exist.
 */
export async function writeFileAtomic(
  file: string,
  data: string | Uint8Array,
  options: WriteFileAtomicOptions = {}
): Promise<void> {
  let mode = options.mode;
  if (options.keepMode) {
    try {
      mode = (await fs.stat(file)).mode & 0o7777;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
    }
  }
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    await fs.writeFile(temp, data, { flag: 'wx', ...(mode === undefined ? {} : { mode }) });
    if (mode !== undefined) await fs.chmod(temp, mode);
    await fs.rename(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch((): void => undefined);
    throw error;
  }
}
