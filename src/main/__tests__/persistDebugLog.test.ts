import fs from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { getDebugLogPath, persistDebugLog, watchDebugLog } from '../persistDebugLog';

describe('persistDebugLog', () => {
  beforeEach(() => {
    fs.rmSync(getDebugLogPath(), { force: true });
  });

  it('keeps the file bounded within one session', () => {
    const payload = 'x'.repeat(1_000);
    // 6 MB of lines from one process, as a runaway error loop would write.
    for (let i = 0; i < 6_000; i += 1) persistDebugLog('test', 'line', { payload });
    expect(fs.statSync(getDebugLogPath()).size).toBeLessThanOrEqual(2.5 * 1024 * 1024);
  });

  it('starts the file on a whole line after it shrinks', () => {
    // Line lengths that don't divide the kept size, so the cut lands inside a line.
    const payload = 'x'.repeat(997);
    for (let i = 0; i < 3_000; i += 1) persistDebugLog('test', 'line', { payload });
    const lines = fs.readFileSync(getDebugLogPath(), 'utf8').split('\n').filter(Boolean);
    expect(lines.length).toBeLessThan(3_000);
    for (const line of lines) expect(() => JSON.parse(line)).not.toThrow();
  });
});

describe('watchDebugLog', () => {
  it('passes each appended line, including ones the file drops when it shrinks, until stopped', () => {
    const lines: string[] = [];
    const stop = watchDebugLog((line) => lines.push(line));
    const payload = 'x'.repeat(1_000);
    for (let i = 0; i < 3_000; i += 1) persistDebugLog('test', `line ${i}`, { payload });
    stop();
    persistDebugLog('test', 'after stop');
    expect(lines).toHaveLength(3_000);
    expect(JSON.parse(lines[0]).message).toBe('line 0');
    expect(lines[0].endsWith('\n')).toBe(false);
    expect(fs.readFileSync(getDebugLogPath(), 'utf8')).not.toContain('"line 0"');
  });

  it('keeps logging when a listener throws', () => {
    const stop = watchDebugLog(() => {
      throw new Error('listener');
    });
    persistDebugLog('test', 'still written');
    stop();
    expect(fs.readFileSync(getDebugLogPath(), 'utf8')).toContain('still written');
  });
});
