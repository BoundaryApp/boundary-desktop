import fs from 'node:fs';
import path from 'node:path';
import type { FullDiskAccess } from '../../../shared/types/hostBridge';

/**
 * Whether macOS has given Boundary Full Disk Access (host access phase 4). No API reports it, so
 * Boundary opens, and closes without reading, a file only that grant allows: the user's TCC
 * database, then the system one. A refusal or a missing file at both counts as not granted.
 */

export const FULL_DISK_ACCESS_URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles';

function openAndClose(file: string): void {
  fs.closeSync(fs.openSync(file, 'r'));
}

export function checkFullDiskAccess(home: string, open: (file: string) => void = openAndClose): FullDiskAccess {
  const files = [
    path.join(home, 'Library/Application Support/com.apple.TCC/TCC.db'),
    '/Library/Application Support/com.apple.TCC/TCC.db',
  ];
  for (const file of files) {
    try {
      open(file);
      return 'granted';
    } catch {
      // EPERM or EACCES without the grant, ENOENT on an unusual install: try the next one.
    }
  }
  return 'missing';
}
