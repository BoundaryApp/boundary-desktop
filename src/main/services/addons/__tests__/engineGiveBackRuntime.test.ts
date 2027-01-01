import { beforeEach, expect, it, vi } from 'vitest';
import { recordCountedReservations, resetEngineSizeRecordForTests } from '../../containerRuntime/engineSizeRecord';
import { resetAddonLockForTests, runExclusive } from '../addonLock';
import { registerGiveBackHandlers } from '../engineGiveBackRuntime';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  broadcast: vi.fn(),
  runtime: null as { origin: string; kind: string } | null,
  engineControl: true,
  localStack: false,
  reserved: {} as Record<string, number>,
}));
const add = vi.hoisted(() => (channel: string, fn: (...args: unknown[]) => unknown) => { h.handlers.set(channel, fn); });

vi.mock('node:os', async (importOriginal) => {
  const os = await importOriginal<typeof import('node:os')>();
  return { ...os, default: { ...os, totalmem: () => 32 * 1024 ** 3 } };
});
vi.mock('../../../ipc', () => ({ handle: add, handleResult: add }));
vi.mock('../../windows', () => ({ broadcast: h.broadcast }));
vi.mock('../../runningWork', () => ({ runningWork: async (): Promise<unknown[]> => [] }));
vi.mock('../../assistant/AssistantStackService', () => ({ isAssistantStackReady: async () => true }));
vi.mock('../../assistant/localStackMode', () => ({ isLocalAssistantStackMode: () => h.localStack }));
vi.mock('../../stackHost/capabilities', () => ({ hasStackCapability: () => h.engineControl }));
vi.mock('../../containerRuntime/resolveContainerRuntime', () => ({ resolvedContainerRuntime: () => h.runtime }));
vi.mock('../../resources/HostResourceAttribution', () => ({ readPodmanMachineReservedBytes: async () => 8 * 1024 ** 3 }));
vi.mock('../engineReservations', () => ({ engineReservationsMiB: async () => h.reserved }));
vi.mock('../engineMakeRoomRuntime', () => ({ createDefaultMakeRoomDeps: () => ({}) }));
vi.mock('../../../persistDebugLog', () => ({ persistDebugLog: vi.fn(), serializeError: String }));

beforeEach(() => {
  resetAddonLockForTests();
  resetEngineSizeRecordForTests();
  Object.assign(h, { runtime: { origin: 'bundled', kind: 'podman' }, engineControl: true, localStack: false, reserved: {} });
  h.broadcast.mockClear();
  recordCountedReservations(['lightrag']);
  registerGiveBackHandlers();
});

/** Ends some add-on work and lets the look that follows finish. */
async function turnOffSomething(): Promise<unknown> {
  await runExclusive(async (): Promise<void> => undefined);
  await new Promise((resolve) => setImmediate(resolve));
  return h.handlers.get('engine:give-back-view')?.();
}

it('offers the memory when add-on work ends with something off', async () => {
  expect(await turnOffSomething()).toEqual({ kind: 'offer', mib: 3072 });
  expect(h.broadcast).toHaveBeenCalledWith('engine:give-back-changed', { kind: 'offer', mib: 3072 });
});

it.each([
  ['Docker Desktop', { runtime: { origin: 'system', kind: 'docker' } }],
  ['an engine that has not started', { runtime: null }],
  ['a stack on another computer', { engineControl: false }],
  ['a local development stack', { localStack: true }],
])('offers nothing on %s', async (_name, state) => {
  Object.assign(h, state);
  expect(await turnOffSomething()).toBeNull();
  expect(h.broadcast).not.toHaveBeenCalled();
});
