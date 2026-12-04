import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STACK_CAPABILITY_MISSING_TEXT } from '../../../../shared/stackCapabilities';

const stored = vi.hoisted(() => ({ location: undefined as unknown }));

vi.mock('../../../persistDebugLog', () => ({ persistDebugLog: vi.fn() }));

const probe = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock('../callbackProbe', () => ({ probeCallbacks: (...args: unknown[]) => probe.fn(...args) }));

vi.mock('../../assistant/AssistantStackStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../assistant/AssistantStackStore')>()),
  getStoredStackHostLocation: () => stored.location,
}));

import {
  StackHostNotConnected,
  closeStackHost,
  connectedSshStackHost,
  getStackEndpoints,
  getStackFiles,
  getStackLinkState,
  onStackLinkChange,
  reconnectStackHostNow,
  recheckCallbacks,
  selectStackHost,
  type StackLinkState,
} from '../activeStack';
import { getCallbackState, onCallbackStateChange } from '../callbackState';
import { StackLinkError, type LinkFailureReason } from '../link/linkErrors';
import type { SshStackHost } from '../sshStackHost';
import type { Duplex } from 'node:stream';
import { getStackCapabilities, stackCapabilityRefusal } from '../capabilities';
import { createFakeSshStackHost, fakeSelectionDeps } from './fakeSshStackHost';

const ssh = (host = 'pc.example.com') => ({
  kind: 'ssh',
  host,
  user: 'ana',
  key: { kind: 'agent' },
  stackFolder: '/srv/stack',
  hostKeyFingerprint: 'SHA256:abc',
});

describe('the active stack host', () => {
  beforeEach(() => {
    stored.location = undefined;
    vi.stubEnv('BOUNDARY_ASSISTANT_ROOT', undefined);
  });

  afterEach(async () => {
    await closeStackHost();
  });

  it('is this computer with every capability when nothing is stored', async () => {
    expect(await selectStackHost(fakeSelectionDeps([]))).toEqual({ kind: 'local' });
    expect(connectedSshStackHost()).toBeNull();
    expect(getStackCapabilities()).toEqual({ hostFolders: true, hostCallbacks: true, provision: true, engineControl: true });
  });

  it('has none of the four capabilities on an SSH location, connected or not', () => {
    stored.location = ssh();
    expect(getStackCapabilities()).toEqual({ hostFolders: false, hostCallbacks: false, provision: false, engineControl: false });
    expect(stackCapabilityRefusal('hostFolders')).toBe(STACK_CAPABILITY_MISSING_TEXT.hostFolders);
    expect(stackCapabilityRefusal('provision')).toBe(STACK_CAPABILITY_MISSING_TEXT.provision);
  });

  it('refuses files and endpoints until the SSH host is open, instead of using this computer', async () => {
    stored.location = ssh();
    expect(() => connectedSshStackHost()).toThrow(StackHostNotConnected);
    expect(() => getStackEndpoints().url('apiServer', '/health')).toThrow(StackHostNotConnected);
    await expect(getStackFiles().readText('stack', '.env')).rejects.toBeInstanceOf(StackHostNotConnected);
  });

  it('sends files and endpoints to the open SSH host, and keeps it', async () => {
    stored.location = ssh();
    const host = createFakeSshStackHost({ files: { 'stack:.env': 'A=1\n' }, ports: { apiServer: 50123 } });
    const deps = fakeSelectionDeps([host]);
    expect(await selectStackHost(deps)).toEqual({ kind: 'ssh', host });
    expect(connectedSshStackHost()).toBe(host);
    expect(await getStackFiles().readText('stack', '.env')).toBe('A=1\n');
    expect(getStackEndpoints().url('apiServer', '/health')).toBe('http://127.0.0.1:50123/health');
    expect(await selectStackHost(deps)).toEqual({ kind: 'ssh', host });
    expect(deps.connects).toHaveLength(1);
  });

  it('shares one connection attempt between callers', async () => {
    stored.location = ssh();
    const host = createFakeSshStackHost();
    const deps = fakeSelectionDeps([host]);
    const [a, b] = await Promise.all([selectStackHost(deps), selectStackHost(deps)]);
    expect(a).toEqual({ kind: 'ssh', host });
    expect(b).toEqual({ kind: 'ssh', host });
    expect(deps.connects).toHaveLength(1);
  });

  it('closes the host when the location moves to another computer or back to this one', async () => {
    stored.location = ssh();
    const first = createFakeSshStackHost();
    const second = createFakeSshStackHost();
    const deps = fakeSelectionDeps([first, second]);
    await selectStackHost(deps);
    stored.location = ssh('other.example.com');
    expect(await selectStackHost(deps)).toEqual({ kind: 'ssh', host: second });
    expect(first.close).toHaveBeenCalled();
    expect(deps.connects.map((t) => ('host' in t ? t.host : null))).toEqual(['pc.example.com', 'other.example.com']);
    stored.location = undefined;
    expect(await selectStackHost(deps)).toEqual({ kind: 'local' });
    expect(second.close).toHaveBeenCalled();
  });

  it('reports a stack that needs an upgrade without opening a host', async () => {
    stored.location = ssh();
    const deps = fakeSelectionDeps([createFakeSshStackHost()], 'v0.3.17');
    deps.version = 'v0.3.18';
    const result = await selectStackHost(deps);
    expect(result).toMatchObject({ kind: 'error', selection: { reason: 'needs_upgrade', found: 'v0.3.17' } });
    expect(() => connectedSshStackHost()).toThrow(StackHostNotConnected);
  });

  it('reports a malformed stored location instead of using this computer', async () => {
    stored.location = { kind: 'ssh', host: 'pc.example.com' };
    expect(await selectStackHost(fakeSelectionDeps([]))).toEqual({
      kind: 'error',
      message: 'The stored stack location has no user.',
    });
    expect(getStackCapabilities().provision).toBe(false);
  });
});

describe('reconnecting a dropped SSH host', () => {
  const GAP = 'Boundary lost its connection to the agent stack on ana@pc.example.com and is reconnecting.';

  /** A location reached through a listener, so each attempt's outcome can be set by `opens`. */
  const viaLocation = (host = 'pc.example.com') => ({ ...ssh(host), via: { kind: 'listener', listenerKey: 'a'.repeat(64) } });

  /** Makes each link open succeed ('ok') or fail with a listener reason, in order; later ones repeat the last. */
  const linkOutcomes = (deps: ReturnType<typeof fakeSelectionDeps>, outcomes: ('ok' | LinkFailureReason)[]) => {
    const opened: number[] = [];
    deps.openLink = async () => {
      opened.push(Date.now());
      const next = outcomes.length > 1 ? outcomes.shift()! : outcomes[0];
      if (next !== 'ok') throw new StackLinkError(next, 'TEST');
      return { destroy: (): void => undefined } as unknown as Duplex;
    };
    return opened;
  };

  const deferred = () => {
    let resolve!: (host: SshStackHost) => void;
    const promise = new Promise<SshStackHost>((r) => (resolve = r));
    return { promise, resolve };
  };

  beforeEach(() => {
    vi.useFakeTimers();
    stored.location = ssh();
  });

  afterEach(async () => {
    await closeStackHost();
    vi.useRealTimers();
  });

  it('a drop reconnects after 1 s and keeps the gateway port', async () => {
    const first = createFakeSshStackHost();
    const second = createFakeSshStackHost();
    const deps = fakeSelectionDeps([first, second]);
    const states: (StackLinkState | null)[] = [];
    const off = onStackLinkChange((state) => states.push(state));
    await selectStackHost(deps);
    expect(getStackLinkState()).toEqual({ state: 'open' });

    first.drop();
    await vi.advanceTimersByTimeAsync(0);
    expect(getStackLinkState()).toEqual({ state: 'reconnecting', host: 'ana@pc.example.com', since: Date.now(), attempts: 0, reason: null });
    expect(() => connectedSshStackHost()).toThrow(GAP);
    expect(() => getStackEndpoints().url('apiServer')).toThrow(StackHostNotConnected);

    await vi.advanceTimersByTimeAsync(999);
    expect(deps.connects).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(deps.connects).toHaveLength(2);
    // The new host is handed the old forwards, so the local ports stay the same, and the old
    // reverse forwards, so it asks for the same remote ports.
    expect(deps.created[1].forwards).toBe(first.forwards);
    expect(deps.created[1].reverse).toBe(first.reverse);
    expect(connectedSshStackHost()).toBe(second);
    expect(getStackLinkState()).toEqual({ state: 'open' });
    expect(states.map((s) => s?.state)).toEqual(['open', 'reconnecting', 'open']);
    off();
  });

  it('retries listener_not_found on 1, 2, 5, 10, 30, 30 s', async () => {
    stored.location = viaLocation();
    const first = createFakeSshStackHost();
    const deps = fakeSelectionDeps([first]);
    const opened = linkOutcomes(deps, ['ok', 'listener_not_found']);
    await selectStackHost(deps);
    const dropAt = Date.now();
    first.drop();
    await vi.advanceTimersByTimeAsync(80_000);
    expect(opened.slice(1).map((t) => t - dropAt)).toEqual([1000, 3000, 8000, 18000, 48000, 78000]);
    expect(getStackLinkState()).toMatchObject({ state: 'reconnecting', attempts: 6, reason: 'listener_not_found' });
  });

  it('listener_refused stops and reports stopped', async () => {
    stored.location = viaLocation();
    const first = createFakeSshStackHost();
    const deps = fakeSelectionDeps([first]);
    const opened = linkOutcomes(deps, ['ok', 'listener_refused']);
    await selectStackHost(deps);
    first.drop();
    await vi.advanceTimersByTimeAsync(1000);
    const state = getStackLinkState();
    expect(state).toMatchObject({ state: 'stopped', host: 'ana@pc.example.com', reason: 'listener_refused' });
    expect(state?.state === 'stopped' && state.message).toMatch(/didn't let this computer in/);
    expect(() => connectedSshStackHost()).toThrow(state?.state === 'stopped' ? state.message : '');
    // The forwards are closed with the loop.
    await expect(first.forwards.forward('127.0.0.1', 1)).rejects.toThrow(/closed/);
    await expect(first.reverse.expose(1)).rejects.toThrow(/closed/);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(opened).toHaveLength(2);
  });

  it('a location change during an attempt closes the new host and ends the loop', async () => {
    const first = createFakeSshStackHost();
    const second = createFakeSshStackHost();
    const held = deferred();
    const deps = fakeSelectionDeps([first, (): Promise<SshStackHost> => held.promise]);
    await selectStackHost(deps);
    first.drop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(deps.created).toHaveLength(2);

    stored.location = ssh('other.example.com');
    held.resolve(second);
    await vi.advanceTimersByTimeAsync(0);
    expect(second.close).toHaveBeenCalled();
    expect(getStackLinkState()).toBeNull();
    await expect(first.forwards.forward('127.0.0.1', 1)).rejects.toThrow(/closed/);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(deps.connects).toHaveLength(2);
  });

  it('a first connect that fails starts no loop', async () => {
    const deps = fakeSelectionDeps([]);
    deps.connect = async (target) => {
      deps.connects.push(target);
      throw new Error('connect ECONNREFUSED');
    };
    expect(await selectStackHost(deps)).toMatchObject({ kind: 'error', selection: { reason: 'connect_failed' } });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(deps.connects).toHaveLength(1);
    expect(getStackLinkState()).toBeNull();
  });

  it('a drop during an attempt runs one loop', async () => {
    const first = createFakeSshStackHost();
    const second = createFakeSshStackHost();
    const third = createFakeSshStackHost();
    const deps = fakeSelectionDeps([
      first,
      async () => {
        // The new connection drops while the host is being created.
        second.drop();
        return second;
      },
      third,
    ]);
    await selectStackHost(deps);
    first.drop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(deps.connects).toHaveLength(2);
    expect(getStackLinkState()).toMatchObject({ state: 'reconnecting' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(deps.connects).toHaveLength(3);
    expect(deps.created[2].forwards).toBe(second.forwards);
    expect(connectedSshStackHost()).toBe(third);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(deps.connects).toHaveLength(3);
  });

  it('reconnectStackHostNow tries at once', async () => {
    stored.location = viaLocation();
    const first = createFakeSshStackHost();
    const deps = fakeSelectionDeps([first]);
    const opened = linkOutcomes(deps, ['ok', 'listener_not_found']);
    await selectStackHost(deps);
    first.drop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(opened).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(500);
    reconnectStackHostNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(opened).toHaveLength(3);
    expect(getStackLinkState()).toMatchObject({ attempts: 1 });
    // The backoff starts over: the next wait is the second one, not the third.
    await vi.advanceTimersByTimeAsync(1999);
    expect(opened).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(opened).toHaveLength(4);
  });

  it('selecting while reconnecting tries at once and gives the new host', async () => {
    const first = createFakeSshStackHost();
    const second = createFakeSshStackHost();
    const deps = fakeSelectionDeps([first, second]);
    await selectStackHost(deps);
    first.drop();
    await vi.advanceTimersByTimeAsync(0);
    expect(await selectStackHost(deps)).toEqual({ kind: 'ssh', host: second });
    expect(deps.connects).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(deps.connects).toHaveLength(2);
  });

  it('selecting while reconnecting says to try again when the attempt fails', async () => {
    stored.location = viaLocation();
    const first = createFakeSshStackHost();
    const deps = fakeSelectionDeps([first]);
    linkOutcomes(deps, ['ok', 'listener_not_found']);
    await selectStackHost(deps);
    first.drop();
    await vi.advanceTimersByTimeAsync(0);
    const result = await selectStackHost(deps);
    // The start-up screen keeps this message until Try again, so it can't promise to clear itself.
    expect(result).toMatchObject({ kind: 'error', message: expect.stringMatching(/Try again/) });
    expect(result).not.toMatchObject({ message: expect.stringMatching(/is reconnecting/) });
  });

  it('closeStackHost ends the loop', async () => {
    const first = createFakeSshStackHost();
    const deps = fakeSelectionDeps([first]);
    await selectStackHost(deps);
    first.drop();
    await vi.advanceTimersByTimeAsync(0);
    await closeStackHost();
    expect(getStackLinkState()).toBeNull();
    await expect(first.forwards.forward('127.0.0.1', 1)).rejects.toThrow(/closed/);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(deps.connects).toHaveLength(1);
  });
});

describe('callbacks from an SSH host (phase 6b)', () => {
  /** Resolves each probe in turn; a probe after the last result repeats it. */
  const probeResults = (...results: unknown[]) => {
    const hosts: unknown[] = [];
    probe.fn.mockImplementation(async (host: unknown) => {
      hosts.push(host);
      return results.length > 1 ? results.shift() : results[0];
    });
    return hosts;
  };

  beforeEach(() => {
    stored.location = ssh();
    probe.fn.mockReset();
    vi.stubEnv('BOUNDARY_STACK_CALLBACKS', '1');
  });

  afterEach(async () => {
    await closeStackHost();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('runs no probe and keeps hostCallbacks off without BOUNDARY_STACK_CALLBACKS=1', async () => {
    vi.stubEnv('BOUNDARY_STACK_CALLBACKS', undefined);
    probeResults({ state: 'on' });
    await selectStackHost(fakeSelectionDeps([createFakeSshStackHost()]));
    await vi.waitFor(() => expect(getStackLinkState()).toEqual({ state: 'open' }));
    expect(probe.fn).not.toHaveBeenCalled();
    expect(getCallbackState()).toBeNull();
    expect(getStackCapabilities().hostCallbacks).toBe(false);
  });

  it('is pending while the first probe runs, then gives hostCallbacks from its answer', async () => {
    let answer!: (state: unknown) => void;
    probe.fn.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    const seen: unknown[] = [];
    const off = onCallbackStateChange((state) => seen.push(state));
    const host = createFakeSshStackHost();
    await selectStackHost(fakeSelectionDeps([host]));
    expect(getCallbackState()).toEqual({ state: 'pending' });
    expect(getStackCapabilities().hostCallbacks).toBe(false);
    await vi.waitFor(() => expect(probe.fn).toHaveBeenCalledWith(host, host.reverse));
    answer({ state: 'on' });
    await vi.waitFor(() => expect(getCallbackState()).toEqual({ state: 'on' }));
    expect(getStackCapabilities()).toEqual({ hostFolders: false, hostCallbacks: true, provision: false, engineControl: false });
    expect(seen).toEqual([{ state: 'pending' }, { state: 'on' }]);
    off();
  });

  it('reports an off reason and keeps hostCallbacks off', async () => {
    probeResults({ state: 'off', reason: 'containers_cannot_reach' });
    await selectStackHost(fakeSelectionDeps([createFakeSshStackHost()]));
    await vi.waitFor(() => expect(getCallbackState()).toEqual({ state: 'off', reason: 'containers_cannot_reach' }));
    expect(getStackCapabilities().hostCallbacks).toBe(false);
  });

  it('keeps the last answer while reconnecting and probes the new host after', async () => {
    vi.useFakeTimers();
    const hosts = probeResults({ state: 'on' }, { state: 'off', reason: 'remote_forwarding_refused' });
    const first = createFakeSshStackHost();
    const second = createFakeSshStackHost();
    await selectStackHost(fakeSelectionDeps([first, second]));
    await vi.advanceTimersByTimeAsync(0);
    expect(getCallbackState()).toEqual({ state: 'on' });
    first.drop();
    await vi.advanceTimersByTimeAsync(0);
    expect(getStackLinkState()).toMatchObject({ state: 'reconnecting' });
    expect(getStackCapabilities().hostCallbacks).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(getStackLinkState()).toEqual({ state: 'open' });
    expect(hosts).toEqual([first, second]);
    expect(getCallbackState()).toEqual({ state: 'off', reason: 'remote_forwarding_refused' });
  });

  it('turns hostCallbacks off once reconnecting stops', async () => {
    vi.useFakeTimers();
    stored.location = { ...ssh(), via: { kind: 'listener', listenerKey: 'a'.repeat(64) } };
    probeResults({ state: 'on' });
    const first = createFakeSshStackHost();
    const deps = fakeSelectionDeps([first]);
    let opens = 0;
    deps.openLink = async () => {
      if (opens++ > 0) throw new StackLinkError('listener_refused', 'TEST');
      return { destroy: (): void => undefined } as unknown as Duplex;
    };
    await selectStackHost(deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(getCallbackState()).toEqual({ state: 'on' });
    first.drop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(getStackLinkState()).toMatchObject({ state: 'stopped' });
    expect(getCallbackState()).toBeNull();
    expect(getStackCapabilities().hostCallbacks).toBe(false);
  });

  it('probes again on recheck while pending, and not once on', async () => {
    probeResults({ state: 'pending' }, { state: 'on' });
    await selectStackHost(fakeSelectionDeps([createFakeSshStackHost()]));
    await recheckCallbacks();
    expect(getCallbackState()).toEqual({ state: 'on' });
    expect(probe.fn).toHaveBeenCalledTimes(2);
    await recheckCallbacks();
    expect(probe.fn).toHaveBeenCalledTimes(2);
  });

  it('drops the answer once the host is closed, and tells listeners', async () => {
    let answer!: (state: unknown) => void;
    probe.fn.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    const seen: unknown[] = [];
    const off = onCallbackStateChange((state) => seen.push(state));
    await selectStackHost(fakeSelectionDeps([createFakeSshStackHost()]));
    await vi.waitFor(() => expect(probe.fn).toHaveBeenCalled());
    await closeStackHost();
    answer({ state: 'on' });
    await new Promise((r) => setTimeout(r, 0));
    expect(getCallbackState()).toBeNull();
    expect(seen).toEqual([{ state: 'pending' }, null]);
    off();
  });

  it('a probe that fails, or a listener that throws, stops no later probe', async () => {
    probe.fn.mockRejectedValueOnce(new Error('listen EACCES')).mockResolvedValue({ state: 'on' });
    const off = onCallbackStateChange(() => {
      throw new Error('window closing');
    });
    await selectStackHost(fakeSelectionDeps([createFakeSshStackHost()]));
    await recheckCallbacks();
    expect(getCallbackState()).toEqual({ state: 'on' });
    expect(probe.fn).toHaveBeenCalledTimes(2);
    off();
  });

  it('a local location has no callback state and every capability', async () => {
    stored.location = undefined;
    await selectStackHost(fakeSelectionDeps([]));
    expect(getCallbackState()).toBeNull();
    expect(probe.fn).not.toHaveBeenCalled();
    expect(getStackCapabilities().hostCallbacks).toBe(true);
  });
});
