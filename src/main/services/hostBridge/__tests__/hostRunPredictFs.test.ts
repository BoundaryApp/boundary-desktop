import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { predictWrites } from '../hostRunPredict';
import { realPredictFs } from '../hostRunPredictFs';

describe('realPredictFs glob', () => {
  let root = '';
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it.each(['My [Proj]', 'a{b,c}', 'what?', 'star*'])('matches inside a folder named %s', async (name) => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'predict-fs-')));
    const cwd = path.join(root, name);
    fs.mkdirSync(cwd);
    fs.writeFileSync(path.join(cwd, 'one.log'), 'x');
    fs.writeFileSync(path.join(cwd, 'two.log'), 'x');
    fs.writeFileSync(path.join(cwd, 'keep.txt'), 'x');
    const prediction = await predictWrites('rm *.log', { cwd, home: root, denyPaths: [], fs: realPredictFs });
    expect(prediction).toEqual({
      kind: 'change',
      writes: [
        { path: path.join(cwd, 'one.log'), op: 'delete' },
        { path: path.join(cwd, 'two.log'), op: 'delete' },
      ],
    });
  });
});
