import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rotateLagLog } from '../perf/lagLog';

vi.mock('electron', () => ({ app: { isPackaged: true, getPath: () => os.tmpdir() } }));

describe('rotateLagLog', () => {
  let dir: string;
  let file: string;
  const rotated = () => path.join(dir, 'lag-probe.1.jsonl');

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lag-log-'));
    file = path.join(dir, 'lag-probe.jsonl');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('moves a large log to .1.jsonl, replacing the older one, and leaves a small one', () => {
    fs.writeFileSync(rotated(), 'old');
    fs.writeFileSync(file, 'x'.repeat(20));
    rotateLagLog(file, 100);
    expect(fs.existsSync(file)).toBe(true);
    rotateLagLog(file, 10);
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readFileSync(rotated(), 'utf8')).toBe('x'.repeat(20));
  });

  it('deletes a .jsonl.1 left by the old scheme and tolerates a missing log', () => {
    fs.writeFileSync(`${file}.1`, 'legacy');
    rotateLagLog(file, 10);
    expect(fs.existsSync(`${file}.1`)).toBe(false);
    expect(fs.existsSync(rotated())).toBe(false);
  });
});
