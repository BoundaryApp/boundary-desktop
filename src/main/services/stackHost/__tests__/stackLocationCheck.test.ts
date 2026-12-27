import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SshStackHostLocation, StackHostLocation } from '../../../../shared/types/stackHostLocation';
import type { SshLocationDraft } from '../../../../shared/types/stackLocation';
import type { SshStackSelection } from '../stackHostSelection';
import { createFakeSshStackHost } from './fakeSshStackHost';
import { persistDebugLog } from '../../../persistDebugLog';

vi.mock('../../../persistDebugLog', () => ({ persistDebugLog: vi.fn() }));
const h = vi.hoisted(() => ({ stored: undefined as unknown }));
vi.mock('../../assistant/AssistantStackStore', () => ({ getStoredStackHostLocation: () => h.stored }));

import { checkStackLocation, getStackLocationState, startingFingerprint, type StackLocationCheckDeps } from '../stackLocationCheck';

const PIN = 'v0.3.17';
const draft: SshLocationDraft = {
  host: 'homeserver.local',
  port: 22,
  user: 'sam',
  key: { kind: 'agent' },
  stackFolder: '/home/sam/agent-stack',
};
const stored: SshStackHostLocation = { kind: 'ssh', ...draft, hostKeyFingerprint: 'SHA256:old' };

function setup(selection: (location: SshStackHostLocation) => SshStackSelection, overrides: Partial<StackLocationCheckDeps> = {}) {
  const selected: SshStackHostLocation[] = [];
  const deps: StackLocationCheckDeps = {
    select: async (location) => {
      selected.push(location);
      return selection(location);
    },
    stored: () => null,
    healthOk: async () => true,
    version: PIN,
    ...overrides,
  };
  return { deps, selected };
}

describe('startingFingerprint', () => {
  it('uses a fingerprint confirmed in the form first', () => {
    expect(startingFingerprint(draft, stored, 'SHA256:new')).toBe('SHA256:new');
  });

  it("uses the stored fingerprint for the stored host and port", () => {
    expect(startingFingerprint(draft, stored)).toBe('SHA256:old');
  });

  it('starts unconfirmed on another host or port than the stored one', () => {
    expect(startingFingerprint({ ...draft, host: 'nas.local' }, stored)).toBeUndefined();
    expect(startingFingerprint({ ...draft, port: 2222 }, stored)).toBeUndefined();
    expect(startingFingerprint(draft, { kind: 'local' })).toBeUndefined();
    expect(startingFingerprint(draft, null)).toBeUndefined();
  });
});

describe('startingFingerprint with a listener', () => {
  const KEY = 'cd'.repeat(32);
  const viaDraft: SshLocationDraft = { ...draft, via: { kind: 'listener', listenerKey: KEY } };
  const viaStored: SshStackHostLocation = { ...stored, via: { kind: 'listener', listenerKey: KEY } };

  it('starts unconfirmed on another listener key', () => {
    const other = { ...viaStored, via: { kind: 'listener' as const, listenerKey: 'ef'.repeat(32) } };
    expect(startingFingerprint(viaDraft, other)).toBeUndefined();
  });

  it('keeps a confirmed fingerprint for the same listener key', () => {
    expect(startingFingerprint(viaDraft, viaStored)).toBe('SHA256:old');
  });

  it('never carries a fingerprint between a listener and an address', () => {
    expect(startingFingerprint(viaDraft, stored)).toBeUndefined();
    expect(startingFingerprint(draft, viaStored)).toBeUndefined();
  });
});

describe('checkStackLocation over a listener', () => {
  const KEY = 'cd'.repeat(32);
  const viaDraft: SshLocationDraft = { ...draft, host: '', via: { kind: 'listener', listenerKey: KEY } };

  it("rejects a listener key that isn't 64 hex without connecting", async () => {
    const { deps, selected } = setup(() => {
      throw new Error('should not connect');
    });
    const result = await checkStackLocation({ ...viaDraft, via: { kind: 'listener', listenerKey: 'abc' } }, undefined, deps);
    expect(result).toMatchObject({
      kind: 'failed',
      reason: 'invalid',
      message: 'Paste the listener key from that computer: 64 characters, 0–9 and a–f.',
    });
    expect(selected).toEqual([]);
  });

  it('accepts a pasted key with capitals and spaces and stores it lowercase', async () => {
    const { deps, selected } = setup(() => ({ ok: false, reason: 'listener_not_found', message: 'gone' }));
    const pasted = `  ${KEY.toUpperCase()}\n`;
    await checkStackLocation({ ...viaDraft, via: { kind: 'listener', listenerKey: pasted } }, undefined, deps);
    expect(selected[0]).toMatchObject({ host: 'listener cdcdcdcd', via: { listenerKey: KEY } });
    expect(startingFingerprint({ ...viaDraft, via: { kind: 'listener', listenerKey: pasted } }, { ...stored, via: { kind: 'listener', listenerKey: KEY } })).toBe('SHA256:old');
  });

  it('fills the label from the key when empty', async () => {
    const { deps, selected } = setup(() => ({ ok: false, reason: 'listener_not_found', message: 'gone' }));
    const result = await checkStackLocation({ ...viaDraft, port: 0 }, undefined, deps);
    expect(result).toMatchObject({ kind: 'failed', reason: 'listener_not_found', message: 'gone' });
    expect(selected[0]).toMatchObject({ host: 'listener cdcdcdcd', via: { listenerKey: KEY } });
    expect(selected[0]).not.toHaveProperty('port');
  });
});

describe('checkStackLocation', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('reports an unconfirmed key with the offered fingerprint', async () => {
    const { deps, selected } = setup(() => ({
      ok: false,
      reason: 'host_key_unconfirmed',
      message: 'unconfirmed',
      fingerprint: 'SHA256:abc',
    }));
    expect(await checkStackLocation(draft, undefined, deps)).toEqual({
      kind: 'host_key_unconfirmed',
      label: 'sam@homeserver.local',
      host: 'homeserver.local',
      fingerprint: 'SHA256:abc',
    });
    expect(selected[0].hostKeyFingerprint).toBeUndefined();
  });

  it('reports a changed key against the stored fingerprint', async () => {
    const { deps, selected } = setup(
      () => ({ ok: false, reason: 'host_key_changed', message: 'changed', fingerprint: 'SHA256:abc' }),
      { stored: (): StackHostLocation => stored }
    );
    expect(await checkStackLocation(draft, undefined, deps)).toMatchObject({
      kind: 'host_key_changed',
      confirmed: 'SHA256:old',
      fingerprint: 'SHA256:abc',
    });
    expect(selected[0].hostKeyFingerprint).toBe('SHA256:old');
  });

  it('reports a missing stack with the folder, the pin and the confirmed location', async () => {
    const { deps } = setup(() => ({ ok: false, reason: 'needs_install', message: 'm', installed: { kind: 'none' } }));
    expect(await checkStackLocation(draft, 'SHA256:abc', deps)).toEqual({
      kind: 'needs_install',
      label: 'sam@homeserver.local',
      host: 'homeserver.local',
      folder: '/home/sam/agent-stack',
      version: PIN,
      location: { kind: 'ssh', ...draft, hostKeyFingerprint: 'SHA256:abc' },
    });
  });

  it('reports an older release, and a checkout to update with git', async () => {
    const release = setup(() => ({
      ok: false,
      reason: 'needs_upgrade',
      message: 'older',
      installed: { kind: 'release', version: 'v0.3.15' },
      found: 'v0.3.15',
    }));
    expect(await checkStackLocation(draft, 'SHA256:abc', release.deps)).toMatchObject({
      kind: 'needs_upgrade',
      found: 'v0.3.15',
      version: PIN,
      checkout: false,
    });
    const checkout = setup(() => ({
      ok: false,
      reason: 'needs_upgrade',
      message: 'update it with git',
      installed: { kind: 'checkout' },
      found: 'v0.3.15-3-gabc',
    }));
    expect(await checkStackLocation(draft, 'SHA256:abc', checkout.deps)).toMatchObject({
      kind: 'needs_upgrade',
      checkout: true,
      message: 'update it with git',
    });
  });

  it.each(['not_a_stack', 'key_unavailable', 'connect_failed'] as const)('passes %s on with its message', async (reason) => {
    const { deps } = setup(() => ({ ok: false, reason, message: `the ${reason} message` }));
    expect(await checkStackLocation(draft, 'SHA256:abc', deps)).toEqual({
      kind: 'failed',
      reason,
      label: 'sam@homeserver.local',
      message: `the ${reason} message`,
    });
  });

  it('adds what to do about a stopped stack to a status script failure', async () => {
    const { deps } = setup(() => ({
      ok: false,
      reason: 'host_failed',
      message: 'scripts/status.sh on sam@homeserver.local exited with 1',
      hostError: 'script_failed',
    }));
    const result = await checkStackLocation(draft, 'SHA256:abc', deps);
    expect(result).toMatchObject({ kind: 'failed', reason: 'host_failed' });
    // The host's error code goes to the debug log, not to the renderer.
    expect(result).not.toHaveProperty('hostError');
    expect(persistDebugLog).toHaveBeenCalledWith('stack-location', 'check', expect.objectContaining({ hostError: 'script_failed' }));
    expect(result.kind === 'failed' && result.message).toContain('start it (make up in its folder), then check again');
  });

  it('is ready when health answers, and closes the host', async () => {
    const host = createFakeSshStackHost();
    const { deps } = setup(() => ({ ok: true, host }));
    expect(await checkStackLocation(draft, 'SHA256:abc', deps)).toEqual({
      kind: 'ready',
      label: 'sam@homeserver.local',
      host: 'homeserver.local',
      version: PIN,
      location: { kind: 'ssh', ...draft, hostKeyFingerprint: 'SHA256:abc' },
    });
    expect(host.close).toHaveBeenCalled();
  });

  it('is not answering after 15 seconds of failed health, and closes the host', async () => {
    const host = createFakeSshStackHost();
    const healthOk = vi.fn(async () => false);
    const { deps } = setup(() => ({ ok: true, host }), { healthOk });
    let result: unknown;
    void checkStackLocation(draft, 'SHA256:abc', deps).then((r) => (result = r));
    await vi.advanceTimersByTimeAsync(14_000);
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(result).toMatchObject({ kind: 'not_answering', host: 'homeserver.local' });
    expect(healthOk.mock.calls.length).toBeGreaterThan(5);
    expect(host.close).toHaveBeenCalled();
  });

  it('rejects an invalid draft without connecting', async () => {
    const { deps, selected } = setup(() => {
      throw new Error('should not connect');
    });
    expect(await checkStackLocation({ ...draft, stackFolder: 'agent-stack' }, undefined, deps)).toMatchObject({
      kind: 'failed',
      reason: 'invalid',
      message: 'The stack folder on that computer must be an absolute path, such as /home/sam/agent-stack.',
    });
    expect(await checkStackLocation({ ...draft, host: ' ' }, undefined, deps)).toMatchObject({ reason: 'invalid' });
    expect(selected).toEqual([]);
  });
});

describe('getStackLocationState', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    h.stored = undefined;
  });

  it('reads the stored location', () => {
    h.stored = stored;
    expect(getStackLocationState(null)).toMatchObject({ location: stored, storedError: null, fixedByEnv: false });
  });

  it("reports a stored location that doesn't parse", () => {
    h.stored = { kind: 'ssh' };
    expect(getStackLocationState(null)).toMatchObject({ location: null, storedError: 'The stored stack location has no host.' });
  });

  it('hides stored values when BOUNDARY_ASSISTANT_ROOT is set', () => {
    h.stored = stored;
    vi.stubEnv('BOUNDARY_ASSISTANT_ROOT', '/Users/dev/assistant');
    expect(getStackLocationState(null)).toMatchObject({ location: null, storedError: null, fixedByEnv: true });
  });
});
