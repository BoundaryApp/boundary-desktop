import os from 'node:os';
import path from 'node:path';
import { vi } from 'vitest';
import type { CirclesHost, CirclesSharing } from '../circlesHost';

/** A sharing piece a test didn't set: any use of it fails the test. */
function unsetSharing(): CirclesSharing {
  const fail = (): never => {
    throw new Error('sharing not set in this test');
  };
  return {
    localModel: fail,
    services: {
      mintKeys: fail,
      revokeKeys: fail,
      upstreamFor: fail,
      instanceKeys: fail,
      shareable: fail,
      handout: fail,
      ownerSignIn: fail,
      mintsMemberKeys: fail,
      entryNames: fail,
      addonName: fail,
      ownerField: fail,
      setOwnerLogin: fail,
      unshared: fail,
    },
    usedServiceRegistry: fail,
    usedServiceKinds: fail,
    exclusive: fail,
    hasHostCallbacks: fail,
    requireHostCallbacks: fail,
    folders: { refuseMessage: fail, facts: fail },
    agentGuard: { check: fail, readBody: fail },
  };
}

/**
 * A host for Circles' tests: every function is a `vi.fn()` that does nothing, the save dialog
 * is cancelled, encryption is unavailable, and stopping a process resolves at once.
 */
export function testCirclesHost(overrides: Partial<CirclesHost> = {}): CirclesHost {
  return {
    appName: 'Boundary',
    handle: vi.fn(),
    handleResult: vi.fn(),
    sendEvent: vi.fn(),
    broadcast: vi.fn(),
    persistDebugLog: vi.fn(),
    // Where the app's own log goes in tests, so diagnostics written beside it land in temp.
    getDebugLogPath: vi.fn(() => path.join(os.tmpdir(), 'boundary-desktop-vitest-logs', 'boundary-debug.log')),
    showWindowNotification: vi.fn(),
    pickSavePath: vi.fn(async () => null),
    isOsEncryptionAvailable: vi.fn(async () => false),
    encryptToBase64: vi.fn(async (value: string) => Buffer.from(value).toString('base64')),
    tryDecryptFromBase64: vi.fn(async (value: string) => Buffer.from(value, 'base64').toString()),
    stopUtilityProcess: vi.fn(async () => undefined),
    sharing: unsetSharing(),
    ...overrides,
  };
}
