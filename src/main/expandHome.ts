import os from 'node:os';
import path from 'node:path';

/** `~` gives `home`, `~/x` gives `home/x`; any other path, relative ones included, is returned as is. */
export function expandHome(p: string, home: string = os.homedir()): string {
  if (p === '~') return home;
  if (p.startsWith('~/')) return path.join(home, p.slice(2));
  return p;
}
