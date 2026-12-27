import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CircleMemberRecord } from '../circleOps';
import { RemovedDevices } from '../removedDevices';

let dir: string;
const file = () => path.join(dir, 'removed-devices.json');
const member = (identity: string, device: string) => ({ identity, device }) as CircleMemberRecord;
const ada = member('ada', 'ada-mac');
const bo = member('bo', 'bo-mac');

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'removed-devices-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('RemovedDevices', () => {
  it('keeps who was removed as device lists by Circle key, across restarts', () => {
    const removed = new RemovedDevices(dir);
    expect(removed.track('one', [ada, bo], [ada])).toEqual([]);
    removed.track('two', [ada, bo], [ada]);
    expect(readFileSync(file(), 'utf8')).toBe('{"one":["bo-mac"],"two":["bo-mac"]}');
    expect(new RemovedDevices(dir).pendingFor('bo-mac')).toEqual(['one', 'two']);
    expect(removed.pendingFor('ada-mac')).toEqual([]);
  });

  it('returns a device that joined again and takes it off the list', () => {
    const removed = new RemovedDevices(dir);
    removed.track('one', [ada, bo], [ada]);
    expect(removed.track('one', [ada], [ada, bo])).toEqual(['bo-mac']);
    expect(removed.pendingFor('bo-mac')).toEqual([]);
    expect(readFileSync(file(), 'utf8')).toBe('{"one":[]}');
  });

  it('counts a member who is back on the same device under a new identity as joined again', () => {
    const removed = new RemovedDevices(dir);
    expect(removed.track('one', [ada, bo], [ada, member('bo-again', 'bo-mac')])).toEqual(['bo-mac']);
  });

  it('writes nothing while nobody has left', () => {
    new RemovedDevices(dir).track('one', [ada], [ada, bo]);
    expect(() => readFileSync(file())).toThrow();
  });

  it('forgets a Circle that is dropped', () => {
    const removed = new RemovedDevices(dir);
    removed.track('one', [ada, bo], [ada]);
    removed.drop('one');
    expect(readFileSync(file(), 'utf8')).toBe('{}');
  });

  it('starts empty when the file can’t be read', () => {
    writeFileSync(file(), 'not json');
    expect(new RemovedDevices(dir).pendingFor('bo-mac')).toEqual([]);
  });
});
