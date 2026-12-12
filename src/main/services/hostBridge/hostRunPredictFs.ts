import fs from 'node:fs';
import path from 'node:path';
import type { PredictFs } from './hostRunPredict';

/** The predictor's view of the disk (Node 24's `fs.promises.glob`). */
export const realPredictFs: PredictFs = {
  realpath: (p) => fs.promises.realpath(p),
  exists: async (p) => {
    try {
      await fs.promises.lstat(p);
      return true;
    } catch {
      return false;
    }
  },
  isDir: async (p) => {
    try {
      return (await fs.promises.stat(p)).isDirectory();
    } catch {
      return false;
    }
  },
  glob: async (pattern, cwd) => {
    const matches: string[] = [];
    // A folder name with `[` or `{` in it must not act as a pattern, so match the part below cwd.
    const base = cwd.replace(/\/+$/, '');
    const relative = pattern.startsWith(`${base}/`) ? pattern.slice(base.length + 1) : pattern;
    for await (const match of fs.promises.glob(relative, { cwd })) matches.push(path.resolve(cwd, match));
    return matches;
  },
};
