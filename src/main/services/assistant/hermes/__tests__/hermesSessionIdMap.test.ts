import { describe, expect, it } from 'vitest';
import { SessionIdMap } from '../hermesSessionIdMap';

function archiveOf(entries: Array<[string, string]> = []) {
  const kept = new Map(entries);
  return {
    kept,
    get: (runtimeId: string) => kept.get(runtimeId) ?? null,
    set: (runtimeId: string, storedId: string): void => {
      kept.set(runtimeId, storedId);
    },
  };
}

describe('SessionIdMap', () => {
  it('resolves a runtime id to its stored id, and leaves an unknown id as it is', () => {
    const ids = new SessionIdMap();
    ids.link('r1', 's1');
    expect(ids.stored('r1')).toBe('s1');
    expect(ids.stored('s1')).toBe('s1');
    expect(ids.stored('other')).toBe('other');
  });

  it('reads an earlier run’s runtime id from the archive, but never calls it live', () => {
    const ids = new SessionIdMap();
    ids.setArchive(archiveOf([['r-old', 's1']]));
    expect(ids.stored('r-old')).toBe('s1');
    expect(ids.runtime('s1')).toBeNull();
    expect(ids.live('r-old')).toBeNull();
  });

  it('archives a runtime id only when it differs from the stored one', () => {
    const ids = new SessionIdMap();
    const archive = archiveOf();
    ids.setArchive(archive);
    ids.link('r1', 's1');
    ids.link('s2', 's2');
    expect([...archive.kept]).toEqual([['r1', 's1']]);
  });

  it('gives the latest runtime id linked to a stored id', () => {
    const ids = new SessionIdMap();
    ids.link('r1', 's1');
    ids.link('r2', 's1');
    expect(ids.runtime('s1')).toBe('r2');
    expect(ids.runtime('r2')).toBeNull();
  });

  it('finds the live id from a stored id or a runtime id', () => {
    const ids = new SessionIdMap();
    ids.link('r1', 's1');
    ids.link('r2', 's1');
    expect(ids.live('s1')).toBe('r2');
    // A runtime id stays itself, even after a later resume opened another.
    expect(ids.live('r1')).toBe('r1');
    expect(ids.live('s9')).toBeNull();
  });

  it('forgets every runtime id of a deleted session and keeps the archive', () => {
    const ids = new SessionIdMap();
    const archive = archiveOf();
    ids.setArchive(archive);
    ids.link('r1', 's1');
    ids.link('r2', 's1');
    ids.link('r3', 's3');
    ids.forgetStored('s1');
    expect(ids.runtime('s1')).toBeNull();
    expect(ids.live('r1')).toBeNull();
    expect(ids.stored('r1')).toBe('s1');
    expect(ids.runtime('s3')).toBe('r3');
  });

  it('leads every id of a replaced session to the new one, whose own runtime id stays the live one', () => {
    const aliases = new Map<string, string>();
    const map = new SessionIdMap();
    map.setArchive({ get: (id) => aliases.get(id) ?? null, set: (id, stored) => void aliases.set(id, stored) });
    map.link('run-1', 'stored-1');
    map.link('run-2', 'stored-2');
    map.replace('run-1', 'run-2');
    expect(['run-1', 'stored-1', 'run-2'].map((id) => map.stored(id))).toEqual(['stored-2', 'stored-2', 'stored-2']);
    expect(map.runtime('stored-2')).toBe('run-2');
    expect(aliases.get('run-1')).toBe('stored-2');
  });
});
