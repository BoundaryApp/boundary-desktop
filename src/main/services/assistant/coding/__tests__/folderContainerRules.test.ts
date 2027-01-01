import { describe, expect, it } from 'vitest';
import {
  decideFolderActions,
  isFolderWorking,
  type FolderContainerState,
  type FolderRulesState,
} from '../folderContainerRules';

const NOW = 1_000_000_000_000;
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

function container(id: string, partial: Partial<FolderContainerState> = {}): FolderContainerState {
  return {
    id,
    granted: 'yes',
    missing: false,
    exited: false,
    current: true,
    startedForLease: false,
    leased: false,
    active: false,
    commands: false,
    lastActiveAt: NOW,
    failingSince: null,
    ...partial,
  };
}

const wants = (id: string, partial = {}) => ({ id, missing: false, failed: false, ...partial });
const decide = (partial: Partial<FolderRulesState>) =>
  decideFolderActions({ now: NOW, containers: [], wanted: [], removedSessions: [], ...partial });
const one = (partial: Partial<FolderContainerState>) => decide({ containers: [container('a', partial)] });
const removed = (rule: string) => [{ type: 'remove', id: 'a', rule }];
const ago = (minutes: number) => NOW - minutes * MIN;

describe('decideFolderActions', () => {
  it('removes a container idle for 15 minutes, and not a moment before', () => {
    expect(one({ lastActiveAt: ago(15) + 1 })).toEqual([]);
    expect(one({ lastActiveAt: ago(15) })).toEqual(removed('idle'));
  });

  it('keeps a working container however long ago its activity was seen', () => {
    expect(one({ leased: true, lastActiveAt: ago(600) })).toEqual([]);
    expect(one({ active: true, lastActiveAt: ago(600) })).toEqual([]);
  });

  it('counts a left-over command as working for 60 minutes', () => {
    expect(one({ commands: true, lastActiveAt: ago(60) + 1 })).toEqual([]);
    expect(one({ commands: true, lastActiveAt: ago(60) })).toEqual(removed('left-over-command'));
  });

  it('counts a container that cannot say as working, until it has been silent for 5 minutes', () => {
    const silent: Partial<FolderContainerState> = { active: null, lastActiveAt: ago(600) };
    expect(one({ ...silent, failingSince: ago(5) + 1 })).toEqual([]);
    expect(one({ ...silent, failingSince: ago(5) })).toEqual(removed('not-answering'));
    expect(one({ ...silent, failingSince: ago(5), leased: true })).toEqual([
      ...removed('not-answering'),
      { type: 'fail', id: 'a', reason: 'not-answering' },
    ]);
  });

  it('removes the container of a removed or deleted folder at once, working or not', () => {
    expect(one({ granted: 'no', leased: true, active: true })).toEqual(removed('ungranted'));
    expect(one({ missing: true, active: true })).toEqual(removed('folder-missing'));
  });

  it.each([
    ['out-of-date', { current: false }],
    ['covered', { granted: 'covered' as const }],
  ])('removes an idle %s container at once and a working one when its task ends', (rule, partial) => {
    expect(one(partial)).toEqual(removed(rule));
    expect(one({ ...partial, leased: true })).toEqual([]);
    expect(one({ ...partial, active: true })).toEqual([]);
  });

  it('replaces an exited container for a new task, and fails the task it was started for', () => {
    const wanted = [wants('a')];
    expect(decide({ containers: [container('a', { exited: true, leased: true })], wanted })).toEqual([
      ...removed('exited'),
      { type: 'start', id: 'a' },
    ]);
    expect(
      decide({ containers: [container('a', { exited: true, leased: true, startedForLease: true })], wanted })
    ).toEqual([...removed('exited'), { type: 'fail', id: 'a', reason: 'exited' }]);
  });

  it('starts a wanted folder once, and not one that failed or is gone', () => {
    expect(decide({ wanted: [wants('a')] })).toEqual([{ type: 'start', id: 'a' }]);
    expect(decide({ wanted: [wants('a')], containers: [container('a', { leased: true })] })).toEqual([]);
    expect(decide({ wanted: [wants('a', { failed: true })] })).toEqual([]);
    expect(decide({ wanted: [wants('a', { missing: true })] })).toEqual([
      { type: 'fail', id: 'a', reason: 'folder-missing' },
    ]);
  });

  it('makes room for a fourth folder by removing the longest-idle one', () => {
    const containers = [
      container('a', { lastActiveAt: ago(2) }),
      container('b', { lastActiveAt: ago(9) }),
      container('c', { leased: true, lastActiveAt: ago(12) }),
    ];
    expect(decide({ containers, wanted: [wants('d')] })).toEqual([
      { type: 'remove', id: 'b', rule: 'limit' },
      { type: 'start', id: 'd' },
    ]);
  });

  it('makes a fourth folder wait while all three work, and serves waiting ones in order', () => {
    const busy = ['a', 'b', 'c'].map((id) => container(id, { active: true }));
    expect(decide({ containers: busy, wanted: [wants('d'), wants('e')] })).toEqual([
      { type: 'wait', id: 'd' },
      { type: 'wait', id: 'e' },
    ]);
    expect(decide({ containers: busy.slice(1), wanted: [wants('d'), wants('e')] })).toEqual([
      { type: 'start', id: 'd' },
      { type: 'wait', id: 'e' },
    ]);
  });

  it('uses the room a removed container leaves', () => {
    const containers = [
      container('a', { granted: 'no' }),
      container('b', { active: true }),
      container('c', { active: true }),
    ];
    expect(decide({ containers, wanted: [wants('d')] })).toEqual([
      { type: 'remove', id: 'a', rule: 'ungranted' },
      { type: 'start', id: 'd' },
    ]);
  });

  it('forgets the sessions of a removed folder after 30 days, never under a running container', () => {
    const removedSessions = [{ id: 'a', removedAt: NOW - 30 * DAY }, { id: 'b', removedAt: NOW - 30 * DAY + 1 }];
    expect(decide({ removedSessions })).toEqual([{ type: 'forget-sessions', id: 'a' }]);
    expect(decide({ removedSessions, containers: [container('a', { active: true })] })).toEqual([]);
  });
});

it('isFolderWorking is false only for a container that answers and has nothing to do', () => {
  expect(isFolderWorking(container('a'), NOW)).toBe(false);
  expect(isFolderWorking(container('a', { active: null }), NOW)).toBe(true);
});
