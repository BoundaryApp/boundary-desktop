import { describe, expect, it, vi } from 'vitest';

vi.mock('../../assistant/AssistantStackService', async () => (await import('./twentyInstallerMocks')).assistantStackServiceMock());
vi.mock('../../assistant/AssistantStackStore', async () => (await import('./twentyInstallerMocks')).storeMock());
vi.mock('../../assistant/resolveAssistantRoot', async () => (await import('./twentyInstallerMocks')).resolveAssistantRootMock());
vi.mock('../../assistant/localStackMode', async () => (await import('./twentyInstallerMocks')).localStackModeMock());
vi.mock('../addonHostFacts', async () => (await import('./twentyInstallerMocks')).addonHostFactsMock());

import type { AddonId, AddonInstallSnapshot } from '../../../../shared/types/addons';
import { getAddonInstaller, routeAddonInstaller } from '../addonRouter';
import type { TwentyInstaller } from '../twentyInstaller';
import type { ActualInstaller } from '../actualInstaller';
import type { BitwardenInstaller } from '../bitwardenInstaller';
import type { EmailInstaller } from '../emailInstaller';
import type { VikunjaInstaller } from '../vikunjaInstaller';
import type { BuiltinAddonInstaller } from '../builtinAddons';

describe('getAddonInstaller', () => {
  it('returns one installer for the app, idle until asked', () => {
    expect(getAddonInstaller()).toBe(getAddonInstaller());
    expect(getAddonInstaller().snapshot()).toBeNull();
  });
});

describe('routeAddonInstaller', () => {
  function fakeRunner() {
    const listeners = new Set<(s: AddonInstallSnapshot) => void>();
    let snap: AddonInstallSnapshot | null = null;
    const calls: string[] = [];
    const call = (name: string) => async (): Promise<void> => {
      calls.push(name);
    };
    return {
      calls,
      emit(next: AddonInstallSnapshot) {
        snap = next;
        listeners.forEach((cb) => cb(next));
      },
      runner: {
        install: call('install'),
        cancel: (): void => {
          calls.push('cancel');
        },
        undo: call('undo'),
        restart: call('restart'),
        start: call('start'),
        turnOff: call('turnOff'),
        remove: call('remove'),
        // A new object each time, as the progress bridge builds it.
        snapshot: () => snap && { ...snap },
        onChange: (cb: (s: AddonInstallSnapshot) => void) => {
          listeners.add(cb);
          return () => listeners.delete(cb);
        },
      },
    };
  }

  it('sends Actual’s runs to its installer and Twenty’s to its own, with the latest snapshot', async () => {
    const twenty = fakeRunner();
    const actual = fakeRunner();
    const routed = routeAddonInstaller(twenty.runner as unknown as TwentyInstaller, actual.runner as unknown as ActualInstaller);
    const seen: string[] = [];
    routed.onChange((s) => seen.push(s.id));
    await routed.install('actual', { access: 'read' });
    await routed.turnOff('twenty');
    await routed.remove('actual', { deleteImages: false });
    expect(actual.calls).toEqual(['install', 'remove']);
    expect(twenty.calls).toEqual(['turnOff']);
    await expect(routed.restart('actual')).rejects.toThrow('Nothing is waiting for a restart.');
    actual.emit({ id: 'actual', kind: 'install', steps: [], done: false });
    twenty.emit({ id: 'twenty', kind: 'install', steps: [], done: true });
    expect(routed.snapshot()?.id).toBe('twenty');
    expect(seen).toEqual(['actual', 'twenty']);
    // Not the first that has one: Actual comes before Twenty.
    actual.emit({ id: 'actual', kind: 'install', steps: [], done: true });
    expect(routed.snapshot()?.id).toBe('actual');
  });

  it('sends Bitwarden’s runs to its installer, with no restart and no image choice', async () => {
    const twenty = fakeRunner();
    const actual = fakeRunner();
    const bitwarden = fakeRunner();
    const routed = routeAddonInstaller(
      twenty.runner as unknown as TwentyInstaller,
      actual.runner as unknown as ActualInstaller,
      bitwarden.runner as unknown as BitwardenInstaller
    );
    await routed.install('bitwarden');
    await routed.turnOff('bitwarden');
    await routed.remove('bitwarden', { deleteImages: true });
    expect(bitwarden.calls).toEqual(['install', 'turnOff', 'remove']);
    expect(twenty.calls).toEqual([]);
    await expect(routed.restart('bitwarden')).rejects.toThrow('Nothing is waiting for a restart.');
    bitwarden.emit({ id: 'bitwarden', kind: 'install', steps: [], done: true });
    expect(routed.snapshot()?.id).toBe('bitwarden');
  });

  it('sends email’s runs to its installer with the saved account, with no restart', async () => {
    const twenty = fakeRunner();
    const actual = fakeRunner();
    const email = fakeRunner();
    const installs: unknown[][] = [];
    email.runner.install = (async (...args: unknown[]) => {
      installs.push(args);
    }) as typeof email.runner.install;
    const routed = routeAddonInstaller(
      twenty.runner as unknown as TwentyInstaller,
      actual.runner as unknown as ActualInstaller,
      undefined,
      email.runner as unknown as EmailInstaller
    );
    await routed.install('email', { email: { account: 'home' } });
    await routed.turnOff('email');
    await routed.remove('email', { deleteImages: false });
    expect(installs).toEqual([['home']]);
    expect(email.calls).toEqual(['turnOff', 'remove']);
    expect(twenty.calls).toEqual([]);
    await expect(routed.restart('email')).rejects.toThrow('Nothing is waiting for a restart.');
    email.emit({ id: 'email', kind: 'install', steps: [], done: true });
    expect(routed.snapshot()?.id).toBe('email');
  });

  it('passes failAt to Twenty’s installer only', async () => {
    const twenty = fakeRunner();
    const actual = fakeRunner();
    const args: Record<string, unknown[]> = { twenty: [], actual: [] };
    twenty.runner.install = (async (...a: unknown[]) => {
      args.twenty!.push(a);
    }) as typeof twenty.runner.install;
    twenty.runner.remove = (async (...a: unknown[]) => {
      args.twenty!.push(a);
    }) as typeof twenty.runner.remove;
    actual.runner.install = (async (...a: unknown[]) => {
      args.actual!.push(a);
    }) as typeof actual.runner.install;
    actual.runner.remove = (async (...a: unknown[]) => {
      args.actual!.push(a);
    }) as typeof actual.runner.remove;
    const routed = routeAddonInstaller(twenty.runner as unknown as TwentyInstaller, actual.runner as unknown as ActualInstaller);
    await routed.install('twenty', { failAt: 'setup' });
    await routed.remove('twenty', { deleteImages: false, failAt: 'delete-data' });
    await routed.install('actual', { failAt: 'setup' });
    await routed.remove('actual', { deleteImages: false, failAt: 'delete-data' });
    expect(args.twenty).toEqual([[{ failAt: 'setup' }], [{ deleteImages: false, failAt: 'delete-data' }]]);
    expect(args.actual).toEqual([[{ access: undefined, remote: undefined }], [{ deleteImages: false }]]);
  });

  it('sends Todo lists’ and the built-in add-ons’ runs to their own installers', async () => {
    const twenty = fakeRunner();
    const actual = fakeRunner();
    const vikunja = fakeRunner();
    const n8n = fakeRunner();
    const lightrag = fakeRunner();
    const routed = routeAddonInstaller(
      twenty.runner as unknown as TwentyInstaller,
      actual.runner as unknown as ActualInstaller,
      undefined,
      undefined,
      vikunja.runner as unknown as VikunjaInstaller,
      {
        n8n: n8n.runner as unknown as BuiltinAddonInstaller,
        lightrag: lightrag.runner as unknown as BuiltinAddonInstaller,
      }
    );
    await routed.install('vikunja');
    await routed.start('n8n');
    await routed.undo('lightrag');
    await routed.remove('lightrag', { deleteImages: true });
    routed.cancel('n8n');
    expect(vikunja.calls).toEqual(['install']);
    expect(n8n.calls).toEqual(['start', 'cancel']);
    expect(lightrag.calls).toEqual(['undo', 'remove']);
    expect(twenty.calls).toEqual([]);
    await expect(routed.restart('n8n')).rejects.toThrow('Nothing is waiting for a restart.');
    n8n.emit({ id: 'n8n', kind: 'install', steps: [], done: true });
    expect(routed.snapshot()?.id).toBe('n8n');
  });

  it('passes Make room on to every installer that has it', async () => {
    const asked: Record<string, unknown[]> = {};
    const recording = (id: string) => {
      const { runner } = fakeRunner();
      return { ...runner, install: async (...args: unknown[]): Promise<void> => void (asked[id] = args) };
    };
    const routed = routeAddonInstaller(
      recording('twenty') as unknown as TwentyInstaller,
      recording('actual') as unknown as ActualInstaller,
      recording('bitwarden') as unknown as BitwardenInstaller,
      undefined,
      undefined,
      { n8n: recording('n8n') as unknown as BuiltinAddonInstaller, lightrag: recording('lightrag') as unknown as BuiltinAddonInstaller }
    );
    for (const id of ['twenty', 'actual', 'bitwarden', 'n8n', 'lightrag'] as const) {
      await routed.install(id, { makeRoom: true });
      expect(asked[id]?.[0]).toMatchObject({ makeRoom: true });
    }
  });

  it('throws when called for an installer this build was not given, or an id it does not know', () => {
    const twenty = fakeRunner();
    const actual = fakeRunner();
    const routed = routeAddonInstaller(twenty.runner as unknown as TwentyInstaller, actual.runner as unknown as ActualInstaller);
    expect(() => routed.install('bitwarden')).toThrow('This build has no Bitwarden installer.');
    expect(() => routed.cancel('vikunja')).toThrow('This build has no Todo lists installer.');
    expect(() => routed.turnOff('lightrag')).toThrow('This build has no lightrag installer.');
    expect(() => routed.start('nope' as AddonId)).toThrow("nope isn't an add-on this build knows.");
    expect(twenty.calls).toEqual([]);
  });
});
