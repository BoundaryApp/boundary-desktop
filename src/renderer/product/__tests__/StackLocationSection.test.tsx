import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { allowCommand } from '../../../shared/stackListenerCommand';
import type { AssistantStackLifecycleSnapshot } from '../../../shared/types/assistantStack';
import type { SshStackHostLocation } from '../../../shared/types/stackHostLocation';
import type {
  StackInstallJobState,
  StackLinkKeyResult,
  StackLocationCheck,
  StackLocationState,
} from '../../../shared/types/stackLocation';
import type { RunningWorkItem } from '../../../shared/types/updates';
import { stubElectronAPI } from '../../__tests__/electronApiFake';
import { loadOn } from '../../__tests__/loadOn';
import { SWITCH_NOTE, StackLocationSection } from '../StackLocationSection';

const location: SshStackHostLocation = {
  kind: 'ssh',
  host: 'homeserver.local',
  port: 22,
  user: 'sam',
  key: { kind: 'agent' },
  stackFolder: '/home/sam/agent-stack',
  hostKeyFingerprint: 'SHA256:abc',
};

const h = vi.hoisted(() => ({
  pushJob: (_: unknown): void => undefined,
}));
const getState = vi.fn<() => Promise<StackLocationState>>();
const check = vi.fn<(p: { draft: unknown; confirmedFingerprint?: string }) => Promise<StackLocationCheck>>();
const startInstall = vi.fn();
const stopInstall = vi.fn();
const giveUpInstall = vi.fn();
const retryInstall = vi.fn();
const switchTo = vi.fn();
const pickKeyFile = vi.fn<() => Promise<string | null>>();
const linkKey = vi.fn<() => Promise<StackLinkKeyResult>>();
const runningWork = vi.fn<() => Promise<RunningWorkItem[]>>();

stubElectronAPI({
  stackLocation: {
    getState: () => getState(),
    check: (p: { draft: unknown; confirmedFingerprint?: string }) => check(p),
    startInstall: (p: unknown) => startInstall(p),
    stopInstall: () => stopInstall(),
    giveUpInstall: () => giveUpInstall(),
    retryInstall: () => retryInstall(),
    switch: (l: unknown) => switchTo(l),
    pickKeyFile: () => pickKeyFile(),
    linkKey: () => linkKey(),
    onJob: (listener: (job: StackInstallJobState) => void) => {
      h.pushJob = listener as (job: unknown) => void;
      return (): void => undefined;
    },
  },
  addons: { runningWork: () => runningWork() },
  assistantStack: {
    getLifecycle: async (): Promise<AssistantStackLifecycleSnapshot> => ({ phase: 'ready', services: [] }),
  },
});

/** This computer's listener key, and the command main builds from it. */
const LINK_KEY = 'ab'.repeat(32);
const ALLOW = allowCommand(LINK_KEY, 'test-mac');

const localState: StackLocationState = { location: { kind: 'local' }, storedError: null, fixedByEnv: false, version: 'v0.3.17', job: null };

beforeEach(() => {
  getState.mockReset().mockResolvedValue(localState);
  check.mockReset();
  startInstall.mockReset().mockResolvedValue({ success: true, job: runningJob() });
  stopInstall.mockReset().mockResolvedValue(true);
  giveUpInstall.mockReset().mockResolvedValue(true);
  retryInstall.mockReset().mockResolvedValue(true);
  switchTo.mockReset().mockResolvedValue({ success: true });
  pickKeyFile.mockReset();
  linkKey.mockReset().mockResolvedValue({ success: true, publicKey: LINK_KEY, allowCommand: ALLOW });
  runningWork.mockReset().mockResolvedValue([]);
});

function runningJob(change: Partial<StackInstallJobState> = {}): StackInstallJobState {
  return {
    key: JSON.stringify(location),
    host: 'homeserver.local',
    kind: 'upgrade',
    version: 'v0.3.17',
    phase: 'running',
    steps: [
      { id: 'download', label: 'Download and check v0.3.17', status: 'done' },
      { id: 'backup', label: 'Back up', status: 'running' },
    ],
    stoppable: false,
    ...change,
  };
}

async function openForm() {
  render(<StackLocationSection />);
  await screen.findByText('Running · 0.3.17');
  fireEvent.click(screen.getByRole('radio', { name: /Another computer/ }));
  fireEvent.change(screen.getByLabelText('Host'), { target: { value: 'homeserver.local' } });
  fireEvent.change(screen.getByLabelText('User'), { target: { value: 'sam' } });
  fireEvent.change(screen.getByLabelText('Stack folder on that computer'), { target: { value: '/home/sam/agent-stack' } });
}

async function checkWith(result: StackLocationCheck) {
  check.mockResolvedValueOnce(result);
  fireEvent.click(screen.getByRole('button', { name: 'Check connection' }));
  await waitFor(() => expect(check).toHaveBeenCalled());
}

describe('StackLocationSection', () => {
  it('shows this computer running, and the form with the note when another computer is picked', async () => {
    await openForm();
    expect(screen.getByText(SWITCH_NOTE)).toBeTruthy();
    expect((screen.getByLabelText('Port') as HTMLInputElement).value).toBe('22');
  });

  it.each([
    ['mac', 'Shared folders, coding folders, calendars on this Mac and the agent browser don’t work'],
    ['windows', 'Shared folders, coding folders and the agent browser don’t work'],
  ] as const)('names what a remote stack can’t do on %s', async (os, features) => {
    const section = await loadOn(os, () => import('../StackLocationSection'));
    expect(section.SWITCH_NOTE).toContain(features);
  });

  it('confirms an offered host key and checks again with it', async () => {
    await openForm();
    await checkWith({ kind: 'host_key_unconfirmed', label: 'sam@homeserver.local', host: 'homeserver.local', fingerprint: 'SHA256:abc' });
    expect(await screen.findByText('Is this homeserver.local?')).toBeTruthy();
    expect(screen.getByText('ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub')).toBeTruthy();
    check.mockResolvedValueOnce({ kind: 'ready', label: 'sam@homeserver.local', host: 'homeserver.local', version: 'v0.3.17', location });
    fireEvent.click(screen.getByRole('button', { name: 'It matches, connect' }));
    await screen.findByText('The stack on homeserver.local is running');
    expect(check.mock.calls[1][0].confirmedFingerprint).toBe('SHA256:abc');
  });

  it('drops a confirmed fingerprint when the host changes', async () => {
    await openForm();
    await checkWith({ kind: 'host_key_unconfirmed', label: 'l', host: 'homeserver.local', fingerprint: 'SHA256:abc' });
    check.mockResolvedValueOnce({ kind: 'needs_install', label: 'l', host: 'homeserver.local', folder: '/f', version: 'v0.3.17', location });
    fireEvent.click(await screen.findByRole('button', { name: 'It matches, connect' }));
    await screen.findByText('There’s no agent stack in /f');
    fireEvent.change(screen.getByLabelText('Host'), { target: { value: 'nas.local' } });
    await checkWith({ kind: 'failed', reason: 'connect_failed', label: 'sam@nas.local', message: 'refused' });
    expect(check.mock.calls[2][0].confirmedFingerprint).toBeUndefined();
  });

  it('shows a changed key with both fingerprints and trusts the new one on a click', async () => {
    await openForm();
    await checkWith({ kind: 'host_key_changed', label: 'l', host: 'homeserver.local', confirmed: 'SHA256:old', fingerprint: 'SHA256:new' });
    expect(await screen.findByText('homeserver.local’s host key changed')).toBeTruthy();
    expect(screen.getByText('SHA256:old')).toBeTruthy();
    check.mockResolvedValueOnce({ kind: 'ready', label: 'l', host: 'homeserver.local', version: 'v0.3.17', location });
    fireEvent.click(screen.getByRole('button', { name: 'Trust the new key' }));
    await waitFor(() => expect(check.mock.calls[1][0].confirmedFingerprint).toBe('SHA256:new'));
  });

  it('installs into an empty folder', async () => {
    await openForm();
    await checkWith({ kind: 'needs_install', label: 'l', host: 'homeserver.local', folder: '/home/sam/agent-stack', version: 'v0.3.17', location });
    expect(await screen.findByText(/Install 0.3.17 there\? Boundary downloads it here/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Install' }));
    await waitFor(() => expect(startInstall).toHaveBeenCalledWith({ location, kind: 'install', leaveOutModels: false }));
  });

  it('upgrades an older stack, leaving models out when ticked', async () => {
    await openForm();
    await checkWith({ kind: 'needs_upgrade', label: 'l', host: 'homeserver.local', found: 'v0.3.15', version: 'v0.3.17', checkout: false, message: 'm', location });
    expect(await screen.findByText('The stack there is 0.3.15; this Boundary needs 0.3.17')).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: /Leave downloaded models out of the backup/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Upgrade' }));
    await waitFor(() => expect(startInstall).toHaveBeenCalledWith({ location, kind: 'upgrade', leaveOutModels: true }));
  });

  it('gives a git checkout the update-with-git message and no upgrade button', async () => {
    await openForm();
    await checkWith({ kind: 'needs_upgrade', label: 'l', host: 'h', found: 'v0.3.15', version: 'v0.3.17', checkout: true, message: 'Update it with git.', location });
    expect(await screen.findByText('Update it with git.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Upgrade' })).toBeNull();
  });

  it('shows the steps, offers Stop only when stoppable, then the result and a new check', async () => {
    await openForm();
    await checkWith({ kind: 'needs_upgrade', label: 'l', host: 'homeserver.local', found: 'v0.3.15', version: 'v0.3.17', checkout: false, message: 'm', location });
    fireEvent.click(await screen.findByRole('button', { name: 'Upgrade' }));
    expect(await screen.findByText('Upgrading the stack on homeserver.local')).toBeTruthy();
    expect(screen.getByText('Back up')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
    act(() => h.pushJob(runningJob({ stoppable: true })));
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(stopInstall).toHaveBeenCalled();
    check.mockResolvedValueOnce({ kind: 'ready', label: 'l', host: 'homeserver.local', version: 'v0.3.17', location });
    act(() =>
      h.pushJob(
        runningJob({
          phase: 'done',
          result: {
            version: 'v0.3.17',
            needsUser: [{ message: 'Sign in to the email add-on again', version: 'v0.3.16' }],
            notices: [{ message: 'Twenty turns on from its own setting', version: 'v0.3.16' }],
          },
        })
      )
    );
    expect(screen.getByText('Upgraded to 0.3.17')).toBeTruthy();
    expect(screen.getByText('Needs you')).toBeTruthy();
    expect(screen.getByText('What changed')).toBeTruthy();
    expect(await screen.findByText('The stack on homeserver.local is running')).toBeTruthy();
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('shows a failed install with its step, log, rollback and backup', async () => {
    getState.mockResolvedValue({
      ...localState,
      job: runningJob({
        phase: 'failed',
        error: { code: 'command_failed', message: 'setup.sh failed', step: 'backup', logTail: ['last line'], rolledBack: true, backup: '/b/1', runFolder: '/tmp/run' },
      }),
    });
    render(<StackLocationSection />);
    expect(await screen.findByText('The upgrade on homeserver.local didn’t finish')).toBeTruthy();
    expect(screen.getByText('Failed at: Back up')).toBeTruthy();
    expect(screen.getByText('last line')).toBeTruthy();
    expect(screen.getByText('The previous version was put back and started.')).toBeTruthy();
    expect(screen.getByText('/b/1')).toBeTruthy();
    expect(screen.getByText('/tmp/run')).toBeTruthy();
  });

  it('shows the reconnect attempt and Give up while waiting for the connection', async () => {
    getState.mockResolvedValue({
      ...localState,
      job: runningJob({ waiting: 'connection', reconnecting: { since: 1, attempts: 2 } }),
    });
    render(<StackLocationSection />);
    expect(await screen.findByText('Reconnecting to homeserver.local (attempt 3)…')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Give up' }));
    expect(giveUpInstall).toHaveBeenCalled();
  });

  it('offers Give up without a reconnecting line on the first connect', async () => {
    getState.mockResolvedValue({ ...localState, job: runningJob({ waiting: 'connection' }) });
    render(<StackLocationSection />);
    expect(await screen.findByRole('button', { name: 'Give up' })).toBeTruthy();
    expect(screen.queryByText(/Reconnecting to/)).toBeNull();
  });

  it('offers no Give up while the run just runs', async () => {
    getState.mockResolvedValue({ ...localState, job: runningJob() });
    render(<StackLocationSection />);
    await screen.findByText('Upgrading the stack on homeserver.local');
    expect(screen.queryByRole('button', { name: 'Give up' })).toBeNull();
  });

  it('shows a running step’s detail under its row', async () => {
    getState.mockResolvedValue({
      ...localState,
      job: runningJob({
        steps: [{ id: 'backup', label: 'Back up', status: 'running', detail: 'Copying the database' }],
      }),
    });
    render(<StackLocationSection />);
    expect(await screen.findByText('Copying the database')).toBeTruthy();
  });

  it('offers Try again and Give up on a failure that waits for an answer', async () => {
    getState.mockResolvedValue({
      ...localState,
      job: runningJob({
        phase: 'failed',
        waiting: 'answer',
        error: { code: 'connection_lost', message: 'Lost the connection', step: null, logTail: [], rolledBack: false, backup: null, runFolder: null },
      }),
    });
    render(<StackLocationSection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(retryInstall).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Give up' }));
    expect(giveUpInstall).toHaveBeenCalled();
  });

  it('keeps a job that waits for an answer when a check runs', async () => {
    getState.mockResolvedValue({
      ...localState,
      job: runningJob({
        phase: 'failed',
        waiting: 'answer',
        error: { code: 'connection_lost', message: 'Lost the connection', step: null, logTail: [], rolledBack: false, backup: null, runFolder: null },
      }),
    });
    render(<StackLocationSection />);
    await screen.findByRole('button', { name: 'Try again' });
    fireEvent.click(screen.getByRole('radio', { name: /Another computer/ }));
    fireEvent.change(screen.getByLabelText('Host'), { target: { value: 'homeserver.local' } });
    fireEvent.change(screen.getByLabelText('User'), { target: { value: 'sam' } });
    fireEvent.change(screen.getByLabelText('Stack folder on that computer'), { target: { value: '/home/sam/agent-stack' } });
    check.mockResolvedValueOnce({ kind: 'not_answering', label: 'x', host: 'x' } as StackLocationCheck);
    fireEvent.click(screen.getByRole('button', { name: 'Check connection' }));
    await waitFor(() => expect(check).toHaveBeenCalled());
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Give up' })).toBeTruthy();
  });

  it('offers neither on a plain failure', async () => {
    getState.mockResolvedValue({
      ...localState,
      job: runningJob({
        phase: 'failed',
        error: { code: 'x', message: 'boom', step: null, logTail: [], rolledBack: false, backup: null, runFolder: null },
      }),
    });
    render(<StackLocationSection />);
    await screen.findByText('boom');
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Give up' })).toBeNull();
  });

  it('shows the result note on a done run', async () => {
    getState.mockResolvedValue({
      ...localState,
      job: runningJob({ phase: 'done', result: { version: 'v0.3.17', needsUser: [], notices: [], note: 'Finished, but its report is gone.' } }),
    });
    render(<StackLocationSection />);
    expect(await screen.findByText('Finished, but its report is gone.')).toBeTruthy();
  });

  it('shows a running job read on mount, with its waiting steps', async () => {
    getState.mockResolvedValue({
      ...localState,
      job: runningJob({
        steps: [
          { id: 'download', label: 'Download and check v0.3.17', status: 'done' },
          { id: 'backup', label: 'Back up', status: 'running' },
          { id: 'setup', label: 'Set up', status: 'waiting' },
        ],
      }),
    });
    const { container } = render(<StackLocationSection />);
    expect(await screen.findByText('Upgrading the stack on homeserver.local')).toBeTruthy();
    const looks = [...container.querySelectorAll('[data-look]')].map((row) => row.getAttribute('data-look'));
    expect(looks).toEqual(['done', 'run', 'pending']);
  });

  it('restores the form from a job read on mount and checks it when the job finishes', async () => {
    getState.mockResolvedValue({ ...localState, job: runningJob() });
    render(<StackLocationSection />);
    expect(((await screen.findByLabelText('Host')) as HTMLInputElement).value).toBe('homeserver.local');
    expect((screen.getByLabelText('Stack folder on that computer') as HTMLInputElement).value).toBe('/home/sam/agent-stack');
    check.mockResolvedValueOnce({ kind: 'ready', label: 'sam@homeserver.local', host: 'homeserver.local', version: 'v0.3.17', location });
    act(() => h.pushJob(runningJob({ phase: 'done' })));
    await waitFor(() => expect(check).toHaveBeenCalled());
    expect(check.mock.calls[0][0]).toMatchObject({
      draft: { host: 'homeserver.local', user: 'sam', stackFolder: '/home/sam/agent-stack' },
      confirmedFingerprint: 'SHA256:abc',
    });
  });

  it('drops a check result when the form changes', async () => {
    await openForm();
    await checkWith({ kind: 'ready', label: 'sam@homeserver.local', host: 'homeserver.local', version: 'v0.3.17', location });
    await screen.findByText('The stack on homeserver.local is running');
    fireEvent.change(screen.getByLabelText('Host'), { target: { value: 'other.local' } });
    expect(screen.queryByText('The stack on homeserver.local is running')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Switch to/ })).toBeNull();
  });

  it('ignores a check that answers after the form changed', async () => {
    await openForm();
    let answer: (result: StackLocationCheck) => void = () => undefined;
    check.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    fireEvent.click(screen.getByRole('button', { name: 'Check connection' }));
    await waitFor(() => expect(check).toHaveBeenCalled());
    fireEvent.change(screen.getByLabelText('Host'), { target: { value: 'other.local' } });
    await act(async () => answer({ kind: 'ready', label: 'sam@homeserver.local', host: 'homeserver.local', version: 'v0.3.17', location }));
    expect(screen.queryByText('The stack on homeserver.local is running')).toBeNull();
    expect((screen.getByRole('button', { name: 'Check connection' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('says a ready check of the stored computer reconnects to it', async () => {
    getState.mockResolvedValue({ ...localState, location });
    render(<StackLocationSection />);
    await screen.findByLabelText('Host');
    await checkWith({ kind: 'ready', label: 'sam@homeserver.local', host: 'homeserver.local', version: 'v0.3.17', location });
    expect(await screen.findByText(/Switching saves these settings and reconnects to homeserver.local\./)).toBeTruthy();
  });

  it('picks another key file once one is chosen', async () => {
    await openForm();
    pickKeyFile.mockResolvedValueOnce('/Users/sam/.ssh/id_ed25519');
    fireEvent.change(screen.getByLabelText('Sign in with'), { target: { value: 'file' } });
    await screen.findByText('/Users/sam/.ssh/id_ed25519');
    pickKeyFile.mockResolvedValueOnce('/Users/sam/.ssh/id_rsa');
    fireEvent.click(screen.getByRole('button', { name: 'Choose another key…' }));
    expect(await screen.findByText('/Users/sam/.ssh/id_rsa')).toBeTruthy();
  });

  it('says how to start a stack that isn’t answering', async () => {
    await openForm();
    await checkWith({ kind: 'not_answering', label: 'l', host: 'homeserver.local', location });
    expect(await screen.findByText('The stack on homeserver.local isn’t answering')).toBeTruthy();
    expect(screen.getByText('Start it there (make up in its folder), then check again.')).toBeTruthy();
  });

  it('shows an engine that is down there as the host failing to open', async () => {
    await openForm();
    await checkWith({
      kind: 'failed',
      reason: 'host_failed',
      label: 'sam@homeserver.local',
      message: 'The container engine on sam@homeserver.local isn’t running, so the agent stack at sam@homeserver.local:/s is stopped. Start Docker or Podman there and connect again.',
    });
    expect(await screen.findByText('The agent stack on sam@homeserver.local didn’t open')).toBeTruthy();
    expect(screen.getByText(/Start Docker or Podman there/)).toBeTruthy();
  });

  it('shows a connection failure with Check again', async () => {
    await openForm();
    await checkWith({ kind: 'failed', reason: 'connect_failed', label: 'sam@homeserver.local', message: 'connect ECONNREFUSED' });
    expect(await screen.findByText('Can’t connect to sam@homeserver.local')).toBeTruthy();
    check.mockResolvedValueOnce({ kind: 'ready', label: 'l', host: 'homeserver.local', version: 'v0.3.17', location });
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(await screen.findByText('The stack on homeserver.local is running')).toBeTruthy();
  });

  it('switches when nothing is running', async () => {
    await openForm();
    await checkWith({ kind: 'ready', label: 'l', host: 'homeserver.local', version: 'v0.3.17', location });
    fireEvent.click(await screen.findByRole('button', { name: 'Switch to homeserver.local' }));
    await waitFor(() => expect(switchTo).toHaveBeenCalledWith(location));
  });

  it('asks about running work before switching', async () => {
    runningWork.mockResolvedValue([{ kind: 'chat', title: 'Trip plan' } as RunningWorkItem]);
    await openForm();
    await checkWith({ kind: 'ready', label: 'l', host: 'homeserver.local', version: 'v0.3.17', location });
    fireEvent.click(await screen.findByRole('button', { name: 'Switch to homeserver.local' }));
    expect(await screen.findByRole('button', { name: 'Switch when it finishes' })).toBeTruthy();
    expect(switchTo).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Switch now' }));
    await waitFor(() => expect(switchTo).toHaveBeenCalledWith(location));
  });

  it('queues a switch until the running work ends', async () => {
    runningWork.mockResolvedValue([{ kind: 'chat', title: 'Trip plan' } as RunningWorkItem]);
    await openForm();
    await checkWith({ kind: 'ready', label: 'l', host: 'homeserver.local', version: 'v0.3.17', location });
    fireEvent.click(await screen.findByRole('button', { name: 'Switch to homeserver.local' }));
    const queue = await screen.findByRole('button', { name: 'Switch when it finishes' });
    vi.useFakeTimers();
    try {
      fireEvent.click(queue);
      const queued = screen.getByRole('button', { name: 'Switches when the task finishes' }) as HTMLButtonElement;
      expect(queued.disabled).toBe(true);
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      expect(switchTo).not.toHaveBeenCalled();
      runningWork.mockResolvedValue([]);
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      expect(switchTo).toHaveBeenCalledExactlyOnceWith(location);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops the switch on Cancel', async () => {
    runningWork.mockResolvedValue([{ kind: 'chat', title: 'Trip plan' } as RunningWorkItem]);
    await openForm();
    await checkWith({ kind: 'ready', label: 'l', host: 'homeserver.local', version: 'v0.3.17', location });
    fireEvent.click(await screen.findByRole('button', { name: 'Switch to homeserver.local' }));
    const notice = (await screen.findByRole('button', { name: 'Switch now' })).parentElement!;
    fireEvent.click(within(notice).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('button', { name: 'Switch now' })).toBeNull();
    expect(switchTo).not.toHaveBeenCalled();
  });

  it('shows why a switch failed', async () => {
    switchTo.mockResolvedValue({ success: false, error: "Couldn't stop the agent stack on this computer: x" });
    await openForm();
    await checkWith({ kind: 'ready', label: 'l', host: 'homeserver.local', version: 'v0.3.17', location });
    fireEvent.click(await screen.findByRole('button', { name: 'Switch to homeserver.local' }));
    expect(await screen.findByText("Couldn't stop the agent stack on this computer: x")).toBeTruthy();
  });

  it('shows the stored remote location and confirms before switching back to this computer', async () => {
    getState.mockResolvedValue({ ...localState, location });
    render(<StackLocationSection />);
    expect(await screen.findByText('sam@homeserver.local · Connected · 0.3.17')).toBeTruthy();
    expect(screen.getByText('Not in use')).toBeTruthy();
    expect((screen.getByLabelText('Host') as HTMLInputElement).value).toBe('homeserver.local');
    fireEvent.click(screen.getByRole('radio', { name: /This computer/ }));
    expect(
      screen.getByText(
        'Switching disconnects from homeserver.local and starts the agent stack on this computer. The other computer’s stack keeps running.'
      )
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Switch to this computer' }));
    await waitFor(() => expect(switchTo).toHaveBeenCalledWith({ kind: 'local' }));
  });

  it('disables the cards when the location is fixed by BOUNDARY_ASSISTANT_ROOT', async () => {
    getState.mockResolvedValue({ ...localState, location: null, fixedByEnv: true });
    render(<StackLocationSection />);
    expect(await screen.findByText(/BOUNDARY_ASSISTANT_ROOT names the stack folder/)).toBeTruthy();
    for (const radio of screen.getAllByRole('radio')) expect((radio as HTMLInputElement).disabled).toBe(true);
  });

  it("shows the stored location's error and still switches to this computer", async () => {
    getState.mockResolvedValue({ ...localState, location: null, storedError: 'The stored stack location has no host.' });
    render(<StackLocationSection />);
    expect(await screen.findByText('The stored stack location has no host.')).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: /This computer/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Switch to this computer' }));
    await waitFor(() => expect(switchTo).toHaveBeenCalledWith({ kind: 'local' }));
  });

  it('picks a key file, and goes back to the agent when the picker is cancelled', async () => {
    await openForm();
    pickKeyFile.mockResolvedValueOnce('/Users/sam/.ssh/id_ed25519');
    fireEvent.change(screen.getByLabelText('Sign in with'), { target: { value: 'file' } });
    expect(await screen.findByText('/Users/sam/.ssh/id_ed25519')).toBeTruthy();
    expect((screen.getByLabelText('Sign in with') as HTMLSelectElement).value).toBe('file');
    fireEvent.change(screen.getByLabelText('Sign in with'), { target: { value: 'agent' } });
    pickKeyFile.mockResolvedValueOnce(null);
    fireEvent.change(screen.getByLabelText('Sign in with'), { target: { value: 'file' } });
    await waitFor(() => expect(pickKeyFile).toHaveBeenCalledTimes(2));
    expect((screen.getByLabelText('Sign in with') as HTMLSelectElement).value).toBe('agent');
  });

  it('opens on Another computer when asked', async () => {
    render(<StackLocationSection initialChoice="ssh" />);
    expect(await screen.findByLabelText('Host')).toBeTruthy();
  });
});

describe('StackLocationSection reach it by', () => {
  const KEY = 'cd'.repeat(32);
  const listenerState = (location: SshStackHostLocation | null = null): StackLocationState => ({
    ...localState,
    location,
  });

  async function openListenerForm() {
    getState.mockResolvedValue(listenerState());
    render(<StackLocationSection />);
    await screen.findByText('Running · 0.3.17');
    fireEvent.click(screen.getByRole('radio', { name: /Another computer/ }));
    fireEvent.click(screen.getByRole('radio', { name: /Listener key/ }));
  }

  it('offers Listener key beside Address, and reads the key only once it is picked', async () => {
    await openForm();
    expect(screen.getByText('Reach it by')).toBeTruthy();
    expect((screen.getByRole('radio', { name: /Address/ }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByRole('radio', { name: /Listener key/ })).toBeTruthy();
    expect(linkKey).not.toHaveBeenCalled();
  });

  it('shows the listener key field and the allow command', async () => {
    await openListenerForm();
    expect(screen.getByText('Reach it by')).toBeTruthy();
    expect(screen.getByRole('textbox', { name: 'Listener key' })).toBeTruthy();
    expect(screen.getByText(/download ssh-listener\.sh from the agent stack’s release/)).toBeTruthy();
    expect(screen.getByText('bash ssh-listener.sh setup')).toBeTruthy();
    expect(screen.queryByLabelText('Host')).toBeNull();
    expect(screen.queryByLabelText('Port')).toBeNull();
    expect(screen.getByLabelText('User')).toBeTruthy();
    expect(await screen.findByText(ALLOW)).toBeTruthy();
    expect(screen.getByText('Run this on that computer to let this computer in:')).toBeTruthy();
  });

  it('copies the allow command', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await openListenerForm();
    await screen.findByText(ALLOW);
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    await act(async () => undefined);
    expect(writeText).toHaveBeenCalledWith(ALLOW);
    expect(screen.queryByText('Couldn’t copy the command.')).toBeNull();
  });

  it('says so when the clipboard refuses the allow command', async () => {
    const writeText = vi.fn(async () => {
      throw new Error('Document is not focused.');
    });
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await openListenerForm();
    await screen.findByText(ALLOW);
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    await act(async () => undefined);
    expect(screen.getByText('Couldn’t copy the command.')).toBeTruthy();
  });

  it('finds the typed key again after Address and This computer', async () => {
    await openListenerForm();
    fireEvent.change(screen.getByRole('textbox', { name: 'Listener key' }), { target: { value: KEY } });
    fireEvent.click(screen.getByRole('radio', { name: /Address/ }));
    fireEvent.click(screen.getByRole('radio', { name: /This computer/ }));
    fireEvent.click(screen.getByRole('radio', { name: /Another computer/ }));
    fireEvent.click(screen.getByRole('radio', { name: /Listener key/ }));
    expect((screen.getByRole('textbox', { name: 'Listener key' }) as HTMLInputElement).value).toBe(KEY);
  });

  it('shows the keychain message in place of the command', async () => {
    linkKey.mockResolvedValue({ success: false, error: 'The keychain isn’t available, so this computer has no key yet.' });
    await openListenerForm();
    expect(await screen.findByText('The keychain isn’t available, so this computer has no key yet.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull();
  });

  it('reads the key again on Try again after a keychain error', async () => {
    linkKey.mockResolvedValueOnce({ success: false, error: 'The keychain isn’t available, so this computer has no key yet.' });
    await openListenerForm();
    await screen.findByText('The keychain isn’t available, so this computer has no key yet.');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(ALLOW)).toBeTruthy();
    expect(linkKey).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it('replaces a host typed in Address mode when switching to Listener key', async () => {
    getState.mockResolvedValue(listenerState());
    render(<StackLocationSection />);
    await screen.findByText('Running · 0.3.17');
    fireEvent.click(screen.getByRole('radio', { name: /Another computer/ }));
    fireEvent.change(screen.getByLabelText('Host'), { target: { value: 'homeserver.local' } });
    fireEvent.click(screen.getByRole('radio', { name: /Listener key/ }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Listener key' }), { target: { value: KEY } });
    fireEvent.change(screen.getByLabelText('User'), { target: { value: 'sam' } });
    fireEvent.change(screen.getByLabelText('Stack folder on that computer'), { target: { value: '/home/sam/agent-stack' } });
    check.mockResolvedValueOnce({ kind: 'not_answering', label: 'x', host: 'x' } as StackLocationCheck);
    fireEvent.click(screen.getByRole('button', { name: 'Check connection' }));
    await waitFor(() => expect(check).toHaveBeenCalled());
    expect((check.mock.calls[0][0].draft as { host: string }).host).toBe('listener cdcdcdcd');
  });

  it('keeps the host of a stored listener location', async () => {
    getState.mockResolvedValue(listenerState({ ...location, host: 'my-nas', via: { kind: 'listener', listenerKey: KEY } }));
    render(<StackLocationSection />);
    await screen.findByRole('textbox', { name: 'Listener key' });
    check.mockResolvedValueOnce({ kind: 'not_answering', label: 'x', host: 'x' } as StackLocationCheck);
    fireEvent.click(screen.getByRole('button', { name: 'Check connection' }));
    await waitFor(() => expect(check).toHaveBeenCalled());
    expect((check.mock.calls[0][0].draft as { host: string }).host).toBe('my-nas');
  });

  it('drops a confirmed fingerprint when the listener key changes', async () => {
    await openListenerForm();
    fireEvent.change(screen.getByRole('textbox', { name: 'Listener key' }), { target: { value: KEY } });
    fireEvent.change(screen.getByLabelText('User'), { target: { value: 'sam' } });
    fireEvent.change(screen.getByLabelText('Stack folder on that computer'), { target: { value: '/home/sam/agent-stack' } });
    await checkWith({ kind: 'host_key_unconfirmed', label: 'sam@x', host: 'listener cdcdcdcd', fingerprint: 'SHA256:abc' });
    fireEvent.click(await screen.findByRole('button', { name: 'It matches, connect' }));
    await waitFor(() => expect(check).toHaveBeenCalledTimes(2));
    expect(check.mock.calls[1][0].confirmedFingerprint).toBe('SHA256:abc');
    check.mockResolvedValueOnce({ kind: 'not_answering', label: 'x', host: 'x' } as StackLocationCheck);
    fireEvent.change(screen.getByRole('textbox', { name: 'Listener key' }), { target: { value: 'ef'.repeat(32) } });
    fireEvent.click(screen.getByRole('button', { name: 'Check connection' }));
    await waitFor(() => expect(check).toHaveBeenCalledTimes(3));
    expect(check.mock.calls[2][0].confirmedFingerprint).toBeUndefined();
  });

  it('sends via with the draft', async () => {
    await openListenerForm();
    fireEvent.change(screen.getByRole('textbox', { name: 'Listener key' }), { target: { value: `  ${KEY.toUpperCase()} ` } });
    fireEvent.change(screen.getByLabelText('User'), { target: { value: 'sam' } });
    fireEvent.change(screen.getByLabelText('Stack folder on that computer'), { target: { value: '/home/sam/agent-stack' } });
    check.mockResolvedValueOnce({ kind: 'not_answering', label: 'x', host: 'x' } as StackLocationCheck);
    fireEvent.click(screen.getByRole('button', { name: 'Check connection' }));
    await waitFor(() => expect(check).toHaveBeenCalled());
    const draft = check.mock.calls[0][0].draft as { host: string; via?: { kind: string; listenerKey: string } };
    expect(draft.via).toEqual({ kind: 'listener', listenerKey: KEY });
    expect(draft.host).toBe('listener cdcdcdcd');
  });

  it('keeps the typed key when switching to Address and back', async () => {
    await openListenerForm();
    fireEvent.change(screen.getByRole('textbox', { name: 'Listener key' }), { target: { value: KEY } });
    fireEvent.click(screen.getByRole('radio', { name: /Address/ }));
    expect(screen.getByLabelText('Host')).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: /Listener key/ }));
    expect((screen.getByRole('textbox', { name: 'Listener key' }) as HTMLInputElement).value).toBe(KEY);
  });

  it('shows the refused callout with the allow command', async () => {
    await openListenerForm();
    await screen.findByText(ALLOW);
    await checkWith({
      kind: 'failed',
      reason: 'listener_refused',
      label: 'listener cdcdcdcd',
      message: 'The listener on that computer doesn’t know this computer.',
    });
    expect(await screen.findByText('The listener on that computer doesn’t know this computer.')).toBeTruthy();
    expect(screen.getAllByText(ALLOW)).toHaveLength(2);
    expect(screen.getAllByRole('button', { name: 'Copy' })).toHaveLength(2);
  });

  it('opens on Listener key for a stored listener location', async () => {
    getState.mockResolvedValue(
      listenerState({ ...location, host: 'listener cdcdcdcd', via: { kind: 'listener', listenerKey: KEY } })
    );
    render(<StackLocationSection />);
    const field = (await screen.findByRole('textbox', { name: 'Listener key' })) as HTMLInputElement;
    expect(field.value).toBe(KEY);
    expect((screen.getByRole('radio', { name: /Listener key/ }) as HTMLInputElement).checked).toBe(true);
  });
});
