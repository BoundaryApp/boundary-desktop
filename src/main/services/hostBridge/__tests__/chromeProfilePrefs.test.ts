import fs, { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyProfilePrefs, BOUNDARY_PROFILE_PREFS, mergePrefs } from '../chromeProfilePrefs';

let dir: string;
const prefsFile = () => path.join(dir, 'Default', 'Preferences');
const read = () => JSON.parse(readFileSync(prefsFile(), 'utf8')) as Record<string, unknown>;
const write = (text: string) => {
  mkdirSync(path.join(dir, 'Default'), { recursive: true });
  writeFileSync(prefsFile(), text);
};

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'chrome-prefs-'));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe('mergePrefs', () => {
  it('sets nested values and keeps sibling keys', () => {
    expect(
      mergePrefs(
        { profile: { name: 'Person 1', password_manager_enabled: true }, other: 1 },
        BOUNDARY_PROFILE_PREFS
      )
    ).toEqual({
      other: 1,
      credentials_enable_service: false,
      profile: { name: 'Person 1', password_manager_enabled: false },
      autofill: { profile_enabled: false, credit_card_enabled: false },
    });
  });
});

describe('applyProfilePrefs', () => {
  it('creates the file for a new profile', () => {
    expect(applyProfilePrefs(dir)).toBe('written');
    expect(read()).toEqual(BOUNDARY_PROFILE_PREFS);
  });

  it("merges into Chrome's file and leaves it alone once set", () => {
    write(JSON.stringify({ profile: { name: 'Person 1' }, credentials_enable_service: true }));
    expect(applyProfilePrefs(dir)).toBe('written');
    expect(read()).toMatchObject({ profile: { name: 'Person 1', password_manager_enabled: false }, credentials_enable_service: false });
    expect(applyProfilePrefs(dir)).toBe('unchanged');
  });

  it.each(['{not json', '[]', 'null'])('leaves an unreadable file %j as it is', (text) => {
    write(text);
    expect(applyProfilePrefs(dir)).toBe('unreadable');
    expect(readFileSync(prefsFile(), 'utf8')).toBe(text);
  });

  it.runIf(process.platform !== 'win32')('gives the file the default mode, new or replaced', () => {
    const umask = process.umask(0o022);
    try {
      applyProfilePrefs(dir);
      expect(statSync(prefsFile()).mode & 0o7777).toBe(0o644);
      write('{}');
      chmodSync(prefsFile(), 0o600);
      expect(applyProfilePrefs(dir)).toBe('written');
      expect(statSync(prefsFile()).mode & 0o7777).toBe(0o644);
    } finally {
      process.umask(umask);
    }
  });

  it("keeps Chrome's file and leaves no temp file when the write fails", () => {
    write('{"other":1}');
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw new Error('busy');
    });
    expect(() => applyProfilePrefs(dir)).toThrow('busy');
    expect(readFileSync(prefsFile(), 'utf8')).toBe('{"other":1}');
    expect(readdirSync(path.join(dir, 'Default'))).toEqual(['Preferences']);
  });
});
