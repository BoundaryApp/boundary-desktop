import { describe, expect, it, vi } from 'vitest';
import type { AssistantStackLifecyclePhase } from '../../../../shared/types/assistantStack';
import type { SshStackHostLocation, StackHostLocation } from '../../../../shared/types/stackHostLocation';

vi.mock('../../../persistDebugLog', () => ({ persistDebugLog: vi.fn() }));

import { switchStackLocation, type StackLocationSwitchDeps } from '../stackLocationSwitch';

const remote: SshStackHostLocation = {
  kind: 'ssh',
  host: 'homeserver.local',
  port: 22,
  user: 'sam',
  key: { kind: 'agent' },
  stackFolder: '/home/sam/agent-stack',
  hostKeyFingerprint: 'SHA256:abc',
};

function setup(current: StackHostLocation | null, phase: AssistantStackLifecyclePhase = 'ready') {
  const order: string[] = [];
  const deps: StackLocationSwitchDeps = {
    current: () => current,
    lifecyclePhase: () => phase,
    stopLocalStack: vi.fn(async () => (order.push('stop stack'), { success: true })),
    stopEngine: vi.fn(async () => (order.push('stop engine'), true)),
    store: vi.fn((location: StackHostLocation) => void order.push(`store ${location.kind}`)),
    closeHost: vi.fn(async () => void order.push('close host')),
    startFlow: vi.fn(() => void order.push('start')),
    reloadWindows: vi.fn(() => void order.push('reload')),
    fixedByEnv: () => false,
    installRunning: () => false,
  };
  return { deps, order };
}

describe('switchStackLocation', () => {
  it('stops the local stack and engine before storing, then starts and reloads', async () => {
    const { deps, order } = setup({ kind: 'local' });
    expect(await switchStackLocation(remote, deps)).toEqual({ success: true });
    expect(order).toEqual(['stop stack', 'stop engine', 'store ssh', 'close host', 'start', 'reload']);
    expect(deps.store).toHaveBeenCalledWith(remote);
  });

  it('stores nothing when the local stop fails', async () => {
    const { deps } = setup({ kind: 'local' });
    deps.stopLocalStack = vi.fn(async () => ({ success: false, error: 'compose stop failed' }));
    expect(await switchStackLocation(remote, deps)).toEqual({
      success: false,
      error: "Couldn't stop the agent stack on this computer: compose stop failed",
    });
    expect(deps.store).not.toHaveBeenCalled();
    expect(deps.startFlow).not.toHaveBeenCalled();
  });

  it('stores nothing when the engine stop fails', async () => {
    const { deps } = setup({ kind: 'local' });
    deps.stopEngine = vi.fn(async () => {
      throw new Error('podman machine stop failed');
    });
    expect(await switchStackLocation(remote, deps)).toMatchObject({ success: false });
    expect(deps.store).not.toHaveBeenCalled();
  });

  it("starts this computer's stack again when the engine stop fails after the stack stopped", async () => {
    const { deps, order } = setup({ kind: 'local' });
    deps.stopEngine = vi.fn(async () => {
      throw new Error('podman machine stop failed');
    });
    await switchStackLocation(remote, deps);
    expect(order).toEqual(['stop stack', 'start']);
  });

  it('refuses while BOUNDARY_ASSISTANT_ROOT fixes the location', async () => {
    const { deps } = setup({ kind: 'local' });
    deps.fixedByEnv = () => true;
    expect(await switchStackLocation(remote, deps)).toEqual({
      success: false,
      error: 'BOUNDARY_ASSISTANT_ROOT names the stack folder, so the location can’t change here.',
    });
    expect(deps.stopLocalStack).not.toHaveBeenCalled();
  });

  it('refuses while an install runs', async () => {
    const { deps } = setup({ kind: 'local' });
    deps.installRunning = () => true;
    expect(await switchStackLocation(remote, deps)).toEqual({
      success: false,
      error: 'An install is running. Switch when it finishes.',
    });
    expect(deps.stopLocalStack).not.toHaveBeenCalled();
  });

  it('refuses while the stack is starting', async () => {
    const { deps } = setup({ kind: 'local' }, 'starting');
    expect(await switchStackLocation(remote, deps)).toEqual({
      success: false,
      error: 'The agent stack is starting. Switch when it has finished.',
    });
    expect(deps.stopLocalStack).not.toHaveBeenCalled();
  });

  it('refuses a target that is not a valid location', async () => {
    const { deps } = setup({ kind: 'local' });
    const target = { ...remote, host: '' } as StackHostLocation;
    expect(await switchStackLocation(target, deps)).toEqual({ success: false, error: 'The stored stack location has no host.' });
    expect(deps.stopLocalStack).not.toHaveBeenCalled();
  });

  it.each(['error', 'idle', 'stopped'] as const)(
    'switches from a %s local stack without stopping it, still stopping an engine it started',
    async (phase) => {
      const { deps, order } = setup({ kind: 'local' }, phase);
      expect(await switchStackLocation(remote, deps)).toEqual({ success: true });
      expect(order).toEqual(['stop engine', 'store ssh', 'close host', 'start', 'reload']);
    }
  );

  it('skips the local stop between two remote hosts', async () => {
    const { deps, order } = setup({ ...remote, host: 'nas.local' });
    expect(await switchStackLocation(remote, deps)).toEqual({ success: true });
    expect(order).toEqual(['store ssh', 'close host', 'start', 'reload']);
  });

  it('treats a stored location that does not parse as remote: nothing local runs', async () => {
    const { deps, order } = setup(null);
    expect(await switchStackLocation(remote, deps)).toEqual({ success: true });
    expect(order).toEqual(['store ssh', 'close host', 'start', 'reload']);
  });

  it('switches back to this computer without stopping anything', async () => {
    const { deps, order } = setup(remote);
    expect(await switchStackLocation({ kind: 'local' }, deps)).toEqual({ success: true });
    expect(order).toEqual(['store local', 'close host', 'start', 'reload']);
  });

  it('refuses an SSH target without a confirmed fingerprint', async () => {
    const { deps } = setup({ kind: 'local' });
    const { hostKeyFingerprint: _, ...unconfirmed } = remote;
    expect(await switchStackLocation(unconfirmed, deps)).toEqual({
      success: false,
      error: "homeserver.local's host key hasn't been confirmed. Check the connection first.",
    });
    expect(deps.stopLocalStack).not.toHaveBeenCalled();
  });

  it('refuses a second switch while one runs', async () => {
    const { deps } = setup({ kind: 'local' });
    let release!: () => void;
    deps.stopLocalStack = vi.fn(() => new Promise<{ success: boolean }>((r) => (release = () => r({ success: true }))));
    const first = switchStackLocation(remote, deps);
    expect(await switchStackLocation(remote, deps)).toEqual({ success: false, error: 'A switch is already under way.' });
    release();
    expect(await first).toEqual({ success: true });
  });
});
