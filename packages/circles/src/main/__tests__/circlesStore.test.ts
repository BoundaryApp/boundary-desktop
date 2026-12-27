import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CircleSnapshot } from '../../shared/types';

const remove = vi.hoisted(() => ({ fail: false }));
const keychain = vi.hoisted(() => ({ available: true, rotate: false }));

vi.mock('electron-store', async () => ({ default: (await import('./memoryStore')).MemoryStore }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    rmSync: (...args: Parameters<typeof fs.rmSync>) => {
      if (remove.fail) throw new Error('busy');
      fs.rmSync(...args);
    },
  };
});

import {
  circlesKeptByWipe,
  forgetCircle,
  forgetInviteCode,
  forgetSharedFolder,
  getCircleSharing,
  getInviteCodeIds,
  getNotifyGlobal,
  getNotifyPrefs,
  getReadPositions,
  hasCircles,
  listCircleSecrets,
  listInviteCodeIds,
  loadSharedFolders,
  markCircleLeaving,
  pruneInviteCodes,
  readInviteCode,
  saveCircleSecrets,
  saveInviteCode,
  saveSharedFolder,
  setNotifyGlobal,
  setNotifyPrefs,
  setReadPosition,
  stopSharingWithGoneCircles,
  wipeOutdatedCircles,
  type LocalSharedFolder,
} from '../circlesStore';
import { configureCircles } from '../circlesHost';
import { stored } from './memoryStore';
import { testCirclesHost } from './testHost';

configureCircles(
  testCirclesHost({
    isOsEncryptionAvailable: async () => keychain.available,
    encryptToBase64: async (value: string) => `sealed:${[...value].reverse().join('')}`,
    tryDecryptFromBase64: async (value: string, onReEncrypted?: (next: string) => void) => {
      if (keychain.rotate) onReEncrypted?.(`${value} `);
      return value.startsWith('sealed:') ? [...value.slice(7)].reverse().join('') : null;
    },
  })
);

const SHARING = { models: [{ id: 'm', tools: true }], circles: ['aa'], paused: true, away: false };

describe('invite codes', () => {
  const later = Date.now() + 60_000;
  const view = (key: string, invites: Array<{ id: string; used?: boolean; revoked?: boolean }>): CircleSnapshot => ({
    key,
    name: '',
    myRole: 'admin' as const,
    members: [],
    offers: [],
    needsUpdate: false, writable: true, format: 2,
    invites: invites.map((invite) => ({ used: false, revoked: false, expires: later, ...invite })),
  });

  beforeEach(() => {
    stored.reset({ circles: { aa: 'sealed', bb: 'sealed' } });
    keychain.available = true;
    keychain.rotate = false;
  });

  it('stores a code encrypted and reads it back', async () => {
    await saveInviteCode('aa', 'i1', 'yrb7ei1ngcode', later);
    expect(JSON.stringify(stored.get('inviteCodes'))).not.toContain('yrb7ei1ng');
    expect(stored.get('inviteLabels')).toBeUndefined();
    await expect(readInviteCode('aa', 'i1')).resolves.toBe('yrb7ei1ngcode');
    await expect(readInviteCode('aa', 'i2')).resolves.toBeNull();
    expect(listInviteCodeIds('aa')).toEqual(['i1']);
  });

  it('refuses to store a code without the keychain', async () => {
    keychain.available = false;
    await expect(saveInviteCode('aa', 'i1', 'code', later)).rejects.toThrow('keychain');
    expect(getInviteCodeIds()).toEqual([]);
  });

  it('stores the new ciphertext when the key rotated', async () => {
    await saveInviteCode('aa', 'i1', 'code', later);
    keychain.rotate = true;
    await expect(readInviteCode('aa', 'i1')).resolves.toBe('code');
    expect(listInviteCodeIds('aa')).toEqual(['i1']);
  });

  it('prunes used, revoked and expired invites, and keeps one the view hasn’t shown yet', async () => {
    await saveInviteCode('aa', 'used', 'c', later);
    await saveInviteCode('aa', 'revoked', 'c', later);
    await saveInviteCode('aa', 'expired', 'c', Date.now() - 1);
    await saveInviteCode('aa', 'open', 'c', later);
    await saveInviteCode('aa', 'unseen', 'c', later);
    const kept = pruneInviteCodes([view('aa', [{ id: 'used', used: true }, { id: 'revoked', revoked: true }, { id: 'open' }])]);
    expect(kept.sort()).toEqual(['open', 'unseen']);
    expect(getInviteCodeIds().sort()).toEqual(['open', 'unseen']);
  });

  it('forgets one code, and every code of a Circle that goes', async () => {
    await saveInviteCode('aa', 'i1', 'c', later);
    await saveInviteCode('aa', 'i2', 'c', later);
    await saveInviteCode('bb', 'i3', 'c', later);
    forgetInviteCode('aa', 'i1');
    expect(listInviteCodeIds('aa')).toEqual(['i2']);
    forgetCircle('aa');
    expect(getInviteCodeIds()).toEqual(['i3']);
  });
});

describe('a Circle this user left', () => {
  const sealed = (value: object) => `sealed:${[...JSON.stringify(value)].reverse().join('')}`;

  beforeEach(() => {
    keychain.available = true;
    keychain.rotate = false;
    stored.reset({
      circles: {
        aa: sealed({ namespace: 'n1', key: 'aa', encryptionKey: 'e1' }),
        bb: sealed({ namespace: 'n2', key: 'bb', encryptionKey: 'e2' }),
      },
    });
  });

  it('keeps its secrets, marked as leaving, and drops what only this device used', async () => {
    await saveInviteCode('aa', 'i1', 'c', Date.now() + 60_000);
    setReadPosition('aa', 'general', { author: 'a1', id: 'm1', at: 1 });
    markCircleLeaving('aa');
    const secrets = await listCircleSecrets();
    expect(secrets).toEqual([
      { namespace: 'n1', key: 'aa', encryptionKey: 'e1', leaving: true },
      { namespace: 'n2', key: 'bb', encryptionKey: 'e2' },
    ]);
    expect(JSON.stringify(stored.get('circles'))).not.toContain('leaving');
    expect(listInviteCodeIds('aa')).toEqual([]);
    expect(getReadPositions('aa')).toEqual({});
  });

  it('forgets the mark with the Circle, and when it is joined again', async () => {
    markCircleLeaving('aa');
    markCircleLeaving('bb');
    forgetCircle('aa');
    await saveCircleSecrets({ namespace: 'n3', key: 'bb', encryptionKey: 'e2', leaving: true });
    expect(await listCircleSecrets()).toEqual([{ namespace: 'n3', key: 'bb', encryptionKey: 'e2' }]);
    expect(stored.get('leavingCircles')).toEqual([]);
  });

  it('replaces a Circle’s ciphertext in place when the key rotated', async () => {
    const before = stored.get('circles') as Record<string, string>;
    keychain.rotate = true;
    expect(await listCircleSecrets()).toHaveLength(2);
    expect(stored.get('circles')).toEqual({ aa: `${before.aa} `, bb: `${before.bb} ` });
  });

  it('marks nothing for a Circle it doesn’t have', () => {
    markCircleLeaving('cc');
    expect(stored.get('leavingCircles')).toBeUndefined();
  });
});

describe('what this user shares, once a Circle goes', () => {
  const sharing = { ...SHARING, circles: ['aa', 'bb'], limits: { everyone: { requestsPerDay: 5 }, members: {} } };

  beforeEach(() => stored.reset({ circles: { aa: 'sealed', bb: 'sealed' }, sharing }));

  it.each([
    ['left', markCircleLeaving],
    ['forgotten', forgetCircle],
  ])('stops sharing with a Circle that is %s, and keeps the other settings', (_how, go) => {
    go('aa');
    expect(getCircleSharing()).toEqual({ ...sharing, circles: ['bb'] });
  });

  it('drops Circles an earlier build left listed, and keeps one whose secrets won’t decrypt', () => {
    stored.reset({
      circles: { aa: 'unreadable', bb: 'sealed:' },
      leavingCircles: ['bb'],
      sharing: { ...sharing, circles: ['aa', 'bb', 'gone'] },
    });
    stopSharingWithGoneCircles();
    expect(getCircleSharing()).toEqual({ ...sharing, circles: ['aa'] });
  });

  it('writes no sharing settings for a user who shares nothing', () => {
    stored.reset({ circles: { aa: 'sealed' } });
    forgetCircle('aa');
    stopSharingWithGoneCircles();
    expect(stored.get('sharing')).toBeUndefined();
  });
});

describe('shared folders', () => {
  const folder = (key: string): LocalSharedFolder => ({
    circle: 'aa',
    name: key,
    root: `/Users/jordan/Circles/${key}`,
    secrets: { key, encryptionKey: 'e', namespace: 'n' },
  });

  beforeEach(() => {
    stored.reset();
    keychain.rotate = false;
  });

  it('keeps each by its key, and forgets one', async () => {
    await saveSharedFolder(folder('f1'));
    await saveSharedFolder(folder('f2'));
    expect(await loadSharedFolders()).toEqual([folder('f1'), folder('f2')]);
    forgetSharedFolder('f1');
    expect(await loadSharedFolders()).toEqual([folder('f2')]);
    expect(Object.keys(stored.get('folders') as object)).toEqual(['f2']);
  });
});

describe('read positions', () => {
  beforeEach(() => stored.reset());

  it('keeps one per channel, and forgets a Circle’s when it goes', () => {
    setReadPosition('aa', 'general', { author: 'a1', id: 'm1', at: 1 });
    setReadPosition('aa', 'general', { author: 'a1', id: 'm2', at: 2 });
    setReadPosition('aa', 'garden', { author: 'a2', id: 'm3', at: 3 });
    setReadPosition('bb', 'general', { author: 'a1', id: 'm4', at: 4 });
    expect(getReadPositions('aa')).toEqual({
      general: { author: 'a1', id: 'm2', at: 2 },
      garden: { author: 'a2', id: 'm3', at: 3 },
    });
    forgetCircle('aa');
    expect(getReadPositions('aa')).toEqual({});
    expect(getReadPositions('bb').general?.id).toBe('m4');
  });
});

describe('notification preferences', () => {
  beforeEach(() => stored.reset());

  it('defaults to the Circle default level with channel mentions on', () => {
    expect(getNotifyPrefs('aa')).toEqual({ level: 'default', channelMentions: true });
    expect(getNotifyGlobal()).toEqual({ enabled: true, showText: true });
  });

  it('keeps a Circle’s preferences, and forgets them when the Circle goes', () => {
    setNotifyPrefs('aa', { level: 'mentions', channelMentions: false });
    setNotifyPrefs('bb', { level: 'nothing', channelMentions: true });
    expect(getNotifyPrefs('aa')).toEqual({ level: 'mentions', channelMentions: false });
    forgetCircle('aa');
    expect(getNotifyPrefs('aa')).toEqual({ level: 'default', channelMentions: true });
    expect(getNotifyPrefs('bb').level).toBe('nothing');
  });

  it('forgets them when the user leaves, and keeps the device-wide switches', () => {
    stored.set('circles', { aa: 'sealed' });
    setNotifyPrefs('aa', { level: 'all', channelMentions: false });
    setNotifyGlobal({ enabled: false, showText: false });
    markCircleLeaving('aa');
    expect(getNotifyPrefs('aa').level).toBe('default');
    expect(getNotifyGlobal()).toEqual({ enabled: false, showText: false });
  });
});

describe('wipeOutdatedCircles', () => {
  let dir: string;
  let storageDir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'circles-store-'));
    storageDir = path.join(dir, 'circles');
    mkdirSync(path.join(storageDir, 'corestore'), { recursive: true });
    writeFileSync(path.join(storageDir, 'removed-devices.json'), '{}');
    stored.reset({
      circles: { aa: 'sealed' },
      seeds: 'sealed-seeds',
      displayName: 'Ada',
      providers: { bb: { private: true, trusted: false } },
      sharing: SHARING,
      inviteCodes: { aa: { i1: { code: 'sealed', expires: 1 } } },
    });
    remove.fail = false;
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('removes Circles and their blocks, and keeps what is not tied to a Circle', () => {
    wipeOutdatedCircles(storageDir);
    expect(existsSync(storageDir)).toBe(false);
    expect(hasCircles()).toBe(false);
    expect(getCircleSharing()).toEqual({ ...SHARING, circles: [] });
    expect(stored.get('seeds')).toBe('sealed-seeds');
    expect(stored.get('displayName')).toBe('Ada');
    expect(stored.get('providers')).toEqual({ bb: { private: true, trusted: false } });
    expect(getInviteCodeIds()).toEqual([]);
  });

  it('runs once', () => {
    wipeOutdatedCircles(storageDir);
    stored.set('circles', { cc: 'sealed' });
    mkdirSync(storageDir);
    wipeOutdatedCircles(storageDir);
    expect(hasCircles()).toBe(true);
    expect(existsSync(storageDir)).toBe(true);
  });

  it('tries again next time when the delete fails', () => {
    remove.fail = true;
    expect(() => wipeOutdatedCircles(storageDir)).toThrow('busy');
    expect(hasCircles()).toBe(true);
    remove.fail = false;
    wipeOutdatedCircles(storageDir);
    expect(hasCircles()).toBe(false);
  });

  it('counts no Circle as kept until the wipe has run, then the ones on this device', () => {
    expect(circlesKeptByWipe()).toEqual(new Set());
    wipeOutdatedCircles(storageDir);
    stored.set('circles', { cc: 'sealed' });
    expect(circlesKeptByWipe()).toEqual(new Set(['cc']));
  });

  it('is harmless on a new install', () => {
    rmSync(storageDir, { recursive: true });
    stored.reset();
    expect(() => wipeOutdatedCircles(storageDir)).not.toThrow();
  });
});
