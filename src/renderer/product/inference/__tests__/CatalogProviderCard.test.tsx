import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import { resetIpcStoresForTests } from '../../../lib/ipcStore';
import { MANUAL_LLM_CAPABILITIES } from '../../../../shared/llmConnectionDefaults';
import { PROVIDER_CATALOG } from '../../../../shared/providerCatalog';
import type { SignupRunRecord } from '../../../../shared/providerSignupRuns';
import { setRunningTurnsForTests } from '../../chat/runningTurns';
import type { InferenceProvidersStatus, LlmSlotStatus } from '../../../../shared/types/onboarding';
import { CatalogProviderCard } from '../CatalogProviderCard';

// The Feature flags bridge is not part of the ElectronAPI type; useSignupFlag reads it untyped.
type Stubs = Parameters<typeof stubElectronAPI>[0];
const stubWithFlags = (stubs: Stubs & { featureFlags?: unknown }) => stubElectronAPI(stubs as Stubs);
const flagsGet = (): Mock => (window.electronAPI as unknown as { featureFlags: { get: Mock } }).featureFlags.get;

const chatSend = vi.hoisted(() => ({ requestChatSend: vi.fn(), requestChatOpen: vi.fn() }));
vi.mock('../../chat/chatOpenRequests', () => chatSend);

const entry = PROVIDER_CATALOG[0];
const slot = `provider:${entry.id}` as const;

const onboardingApi = {
  getStatus: vi.fn(),
  saveLlmConnection: vi.fn(),
  probeSlotHealth: vi.fn(),
  setAppDefault: vi.fn(),
  clearLlmSlot: vi.fn(),
};

const connected = (health: LlmSlotStatus['health'] = 'reachable'): LlmSlotStatus => ({
  configured: true,
  endpointUrl: entry.connection.baseUrl,
  modelId: entry.connection.defaultModel,
  provider: entry.id,
  providerDisplayName: entry.displayName,
  apiKey: { configured: true, preview: 'hf_…9z3k' },
  health,
});

describe('CatalogProviderCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetIpcStoresForTests();
    stubElectronAPI({ onboarding: onboardingApi });
    onboardingApi.getStatus.mockResolvedValue({
      configured: true,
      encryptionAvailable: true,
      appDefault: null,
      slots: {},
    });
    onboardingApi.saveLlmConnection.mockResolvedValue({ success: true });
    onboardingApi.probeSlotHealth.mockResolvedValue({ success: true, health: 'reachable' });
    onboardingApi.setAppDefault.mockResolvedValue({ success: true });
    onboardingApi.clearLlmSlot.mockResolvedValue({ success: true });
  });

  const paste = (key: string) => {
    fireEvent.click(screen.getByRole('button', { name: 'Paste a key' }));
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: key } });
  };

  it('shows an unconnected provider as untried with a Paste a key button', () => {
    render(<CatalogProviderCard entry={entry} />);
    expect(screen.getByText(entry.displayName)).toBeTruthy();
    expect(screen.getByText(entry.summary)).toBeTruthy();
    expect(screen.getByText('Not tried yet.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Paste a key' })).toBeTruthy();
  });

  it('opens a password field and saves the key without making it the default, then probes', async () => {
    render(<CatalogProviderCard entry={entry} />);
    paste('hf_secret');
    expect((screen.getByLabelText('API key') as HTMLInputElement).type).toBe('password');
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

    await waitFor(() => expect(onboardingApi.probeSlotHealth).toHaveBeenCalledWith({ slot }));
    expect(onboardingApi.saveLlmConnection).toHaveBeenCalledWith({
      endpointUrl: entry.connection.baseUrl,
      apiKey: 'hf_secret',
      modelId: entry.connection.defaultModel,
      provider: entry.id,
      providerDisplayName: entry.displayName,
      authScheme: 'bearer',
      capabilities: MANUAL_LLM_CAPABILITIES,
      slot,
      makeDefault: false,
    });
    expect(onboardingApi.setAppDefault).not.toHaveBeenCalled();
  });

  it('keeps the slot and says the key was refused when the probe is unauthorized', async () => {
    // What main answers for a refused key: the catalog save skips the test chat and succeeds,
    // then the probe reads the provider's 401 as unauthorized and passes its error text along.
    const saved: InferenceProvidersStatus = {
      configured: true,
      encryptionAvailable: true,
      appDefault: null,
      slots: { [slot]: connected() },
    };
    onboardingApi.saveLlmConnection.mockResolvedValue({ success: true, status: saved });
    onboardingApi.probeSlotHealth.mockResolvedValue({
      success: true,
      health: 'unauthorized',
      status: { ...saved, slots: { [slot]: connected('unauthorized') } },
      error: 'HTTP 401: {"error":"Invalid credentials in Authorization header"}',
    });
    render(<CatalogProviderCard entry={entry} />);
    paste('hf_bad');
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

    expect(await screen.findByText("Hugging Face didn’t accept this key.")).toBeTruthy();
    expect(document.body.textContent).not.toContain('HTTP 401');
    expect(document.body.textContent).not.toContain('Invalid credentials');
    expect(onboardingApi.clearLlmSlot).not.toHaveBeenCalled();
    expect(onboardingApi.setAppDefault).not.toHaveBeenCalled();
    expect(onboardingApi.saveLlmConnection.mock.calls[0][0].makeDefault).toBe(false);
  });

  it('clears the pasted key from the field once Connect resolves, on success or failure', async () => {
    onboardingApi.saveLlmConnection.mockResolvedValue({ success: false, error: 'Save failed.' });
    render(<CatalogProviderCard entry={entry} />);
    paste('hf_secret');
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

    expect(await screen.findByText('Save failed.')).toBeTruthy();
    expect(onboardingApi.probeSlotHealth).not.toHaveBeenCalled();
    expect((screen.getByLabelText('API key') as HTMLInputElement).value).toBe('');
    expect(document.body.innerHTML).not.toContain('hf_secret');

    onboardingApi.saveLlmConnection.mockResolvedValue({ success: true });
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'hf_second' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    await waitFor(() => expect(onboardingApi.probeSlotHealth).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByLabelText('API key')).toBeNull());
    expect(document.body.innerHTML).not.toContain('hf_second');
    // Opened again, the field starts empty.
    fireEvent.click(screen.getByRole('button', { name: 'Paste a key' }));
    expect((screen.getByLabelText('API key') as HTMLInputElement).value).toBe('');
  });

  it('shows the key preview, Make default and Disconnect when connected', async () => {
    render(<CatalogProviderCard entry={entry} status={connected()} isDefault={false} />);
    expect(screen.getByText('hf_…9z3k')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Make default' }));
    await waitFor(() => expect(onboardingApi.setAppDefault).toHaveBeenCalledWith({ slot }));
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    await waitFor(() => expect(onboardingApi.clearLlmSlot).toHaveBeenCalledWith({ slot }));
  });

  it('hides Make default when the slot is already the default', () => {
    render(<CatalogProviderCard entry={entry} status={connected()} isDefault />);
    expect(screen.queryByRole('button', { name: 'Make default' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeTruthy();
  });

  it('clears the key and shows an error when the save call rejects', async () => {
    onboardingApi.saveLlmConnection.mockRejectedValue(new Error('boom hf_secret'));
    render(<CatalogProviderCard entry={entry} />);
    paste('hf_secret');
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

    expect((await screen.findByRole('alert')).textContent).toBe('Unable to connect Hugging Face.');
    expect((screen.getByLabelText('API key') as HTMLInputElement).value).toBe('');
    expect(onboardingApi.probeSlotHealth).not.toHaveBeenCalled();
  });

  it('says the key is saved when only the probe throws', async () => {
    onboardingApi.probeSlotHealth.mockRejectedValue(new Error('down'));
    render(<CatalogProviderCard entry={entry} />);
    paste('hf_secret');
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));

    expect((await screen.findByRole('alert')).textContent).toBe(
      'The key is saved, but Hugging Face couldn’t be checked.'
    );
  });

  it('does not say Connected for an unauthorized slot and offers a new key', () => {
    render(<CatalogProviderCard entry={entry} status={connected('unauthorized')} isDefault={false} />);
    expect(screen.queryByText('Connected')).toBeNull();
    expect(screen.getByText('Unauthorized')).toBeTruthy();
    expect(screen.getByText('Hugging Face didn’t accept this key.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Paste a new key' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Make default' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeTruthy();
  });

  it('shows a status dot in the header like the OpenRouter card', () => {
    const { container, rerender } = render(<CatalogProviderCard entry={entry} />);
    const dot = () => container.querySelector('.hed > .wb-inference-dot');
    expect(dot()?.className).toContain('is-off');
    rerender(<CatalogProviderCard entry={entry} status={connected()} />);
    expect(dot()?.className).toContain('is-ok');
    rerender(<CatalogProviderCard entry={entry} status={connected('unauthorized')} />);
    expect(dot()?.className).toContain('is-bad');
    rerender(<CatalogProviderCard entry={entry} status={connected('unreachable')} />);
    expect(dot()?.className).toContain('is-warn');
  });

  it('shows an error line when Make default or Disconnect rejects', async () => {
    onboardingApi.setAppDefault.mockRejectedValue(new Error('x'));
    onboardingApi.clearLlmSlot.mockRejectedValue(new Error('x'));
    render(<CatalogProviderCard entry={entry} status={connected()} isDefault={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Make default' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Unable to make this the default.');
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toBe('Unable to disconnect.')
    );
  });

  describe('Have the agent sign me up', () => {
    const flags = (on: boolean): { get: Mock; onChanged: Mock } => ({
      get: vi.fn().mockResolvedValue({
        flags: [{ name: 'BOUNDARY_PROVIDER_SIGNUP', on, fromEnv: false, restart: false, label: '', description: '' }],
        restartNeeded: false,
      }),
      onChanged: vi.fn((): (() => void) => () => undefined),
    });
    const start = vi.fn();
    const PROFILE = { email: 'pat@example.com', username: 'pat-example', fullName: 'Pat Example' };
    const fillProfile = () => {
      fireEvent.change(screen.getByLabelText('Email address'), { target: { value: PROFILE.email } });
      fireEvent.change(screen.getByLabelText('Username'), { target: { value: PROFILE.username } });
      fireEvent.change(screen.getByLabelText('Full name'), { target: { value: PROFILE.fullName } });
    };

    beforeEach(() => {
      chatSend.requestChatSend.mockReset();
      chatSend.requestChatSend.mockResolvedValue({ ok: true });
      start.mockReset();
    });

    it('has no start button while the flag is off', async () => {
      stubWithFlags({ featureFlags: flags(false), providerSignup: { start } });
      render(<CatalogProviderCard entry={entry} />);
      await waitFor(() => expect(flagsGet()).toHaveBeenCalled());
      expect(screen.queryByRole('button', { name: 'Have the agent sign me up' })).toBeNull();
    });

    it('starts a run and sends its prompt in the new thread when the flag is on', async () => {
      start.mockResolvedValue({ success: true, threadId: 'thread-1', prompt: 'Sign me up.' });
      stubWithFlags({ featureFlags: flags(true), providerSignup: { start } });
      render(<CatalogProviderCard entry={entry} />);
      fireEvent.click(await screen.findByRole('button', { name: 'Have the agent sign me up' }));
      expect(start).not.toHaveBeenCalled();
      expect(screen.getByText(`Sign up for ${entry.displayName}`)).toBeTruthy();
      fillProfile();
      fireEvent.click(screen.getByRole('button', { name: 'Start' }));
      await waitFor(() =>
        expect(chatSend.requestChatSend).toHaveBeenCalledWith({ chatId: 'thread-1', text: 'Sign me up.' })
      );
      expect(start).toHaveBeenCalledWith({ catalogId: entry.id, profile: PROFILE });
      await waitFor(() => expect(screen.queryByText(`Sign up for ${entry.displayName}`)).toBeNull());
    });

    it('shows the start button for a connected provider too', async () => {
      stubWithFlags({ featureFlags: flags(true), providerSignup: { start } });
      render(<CatalogProviderCard entry={entry} status={connected()} />);
      expect(await screen.findByRole('button', { name: 'Have the agent sign me up' })).toBeTruthy();
    });

    it('shows a start error and sends nothing', async () => {
      start.mockResolvedValue({ success: false, error: 'No agent is available.' });
      stubWithFlags({ featureFlags: flags(true), providerSignup: { start } });
      render(<CatalogProviderCard entry={entry} />);
      fireEvent.click(await screen.findByRole('button', { name: 'Have the agent sign me up' }));
      fillProfile();
      fireEvent.click(screen.getByRole('button', { name: 'Start' }));
      expect((await screen.findByText('No agent is available.')).closest('[role="alert"]')).toBeTruthy();
      expect(screen.getByText(`Sign up for ${entry.displayName}`)).toBeTruthy();
      expect(chatSend.requestChatSend).not.toHaveBeenCalled();
    });

    it('shows the error when the send is refused', async () => {
      start.mockResolvedValue({ success: true, threadId: 'thread-1', prompt: 'Sign me up.' });
      chatSend.requestChatSend.mockResolvedValue({ error: 'Another message is being sent.' });
      stubWithFlags({ featureFlags: flags(true), providerSignup: { start } });
      render(<CatalogProviderCard entry={entry} />);
      fireEvent.click(await screen.findByRole('button', { name: 'Have the agent sign me up' }));
      fillProfile();
      fireEvent.click(screen.getByRole('button', { name: 'Start' }));
      expect(
        await screen.findByText(
          "The chat was created but the request wasn't sent. Open the chat and send it again, or try once more."
        )
      ).toBeTruthy();

      chatSend.requestChatSend.mockResolvedValue({ ok: true });
      fireEvent.click(screen.getByRole('button', { name: 'Have the agent sign me up' }));
      await waitFor(() => expect(chatSend.requestChatSend).toHaveBeenCalledTimes(2));
      expect(chatSend.requestChatSend).toHaveBeenLastCalledWith({ chatId: 'thread-1', text: 'Sign me up.' });
      expect(start).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(screen.queryByText(/The chat was created/)).toBeNull());

      // Sent: the next click starts a new run.
      start.mockResolvedValue({ success: true, threadId: 'thread-2', prompt: 'Again.' });
      fireEvent.click(screen.getByRole('button', { name: 'Have the agent sign me up' }));
      fillProfile();
      fireEvent.click(screen.getByRole('button', { name: 'Start' }));
      await waitFor(() => expect(start).toHaveBeenCalledTimes(2));
    });

    it('tells main the request was sent after Start sends it', async () => {
      const sent = vi.fn().mockResolvedValue(undefined);
      start.mockResolvedValue({ success: true, threadId: 'thread-1', prompt: 'Sign me up.' });
      stubWithFlags({ featureFlags: flags(true), providerSignup: { start, sent } });
      render(<CatalogProviderCard entry={entry} />);
      fireEvent.click(await screen.findByRole('button', { name: 'Have the agent sign me up' }));
      fillProfile();
      fireEvent.click(screen.getByRole('button', { name: 'Start' }));
      await waitFor(() => expect(sent).toHaveBeenCalledWith({ threadId: 'thread-1' }));
    });

    it('does not report sent when the send is refused', async () => {
      const sent = vi.fn();
      start.mockResolvedValue({ success: true, threadId: 'thread-1', prompt: 'Sign me up.' });
      chatSend.requestChatSend.mockResolvedValue({ error: 'Another message is being sent.' });
      stubWithFlags({ featureFlags: flags(true), providerSignup: { start, sent } });
      render(<CatalogProviderCard entry={entry} />);
      fireEvent.click(await screen.findByRole('button', { name: 'Have the agent sign me up' }));
      fillProfile();
      fireEvent.click(screen.getByRole('button', { name: 'Start' }));
      await screen.findByText(/The chat was created/);
      expect(sent).not.toHaveBeenCalled();
    });

    it('shows the give-up line in the sheet only when another sign-up is open', async () => {
      stubWithFlags({ featureFlags: flags(true), providerSignup: { start } });
      const { rerender } = render(<CatalogProviderCard entry={entry} />);
      fireEvent.click(await screen.findByRole('button', { name: 'Have the agent sign me up' }));
      expect(screen.queryByText(/This gives up the open/)).toBeNull();
      rerender(<CatalogProviderCard entry={entry} givesUp="Other Provider" />);
      expect(screen.getByText('This gives up the open Other Provider sign-up.')).toBeTruthy();
    });

    describe('run state', () => {
      it('shows the unsent line and Send it resends, sends and reports sent in order', async () => {
        const order: string[] = [];
        const resend = vi.fn(async () => {
          order.push('resend');
          return { success: true, threadId: 'chat-1', prompt: 'Sign me up.' };
        });
        const sent = vi.fn(async () => {
          order.push('sent');
        });
        chatSend.requestChatSend.mockImplementation(async () => {
          order.push('send');
          return { ok: true };
        });
        setRunningTurnsForTests([]);
        stubWithFlags({ featureFlags: flags(true), providerSignup: { start, resend, sent } });
        render(
          <CatalogProviderCard
            entry={entry}
            run={{
              catalogId: entry.id,
              sessionId: 'chat-1',
              startedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
              unsent: true,
            }}
          />
        );
        expect(screen.getByText("The sign-up request wasn't sent.")).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: 'Send it' }));
        await waitFor(() => expect(sent).toHaveBeenCalledWith({ threadId: 'chat-1' }));
        expect(resend).toHaveBeenCalledWith({ catalogId: entry.id });
        expect(chatSend.requestChatSend).toHaveBeenCalledWith({ chatId: 'chat-1', text: 'Sign me up.' });
        expect(order).toEqual(['resend', 'send', 'sent']);
      });

      it('shows a resend error in the sign-up callout and sends nothing', async () => {
        const resend = vi.fn().mockResolvedValue({ success: false, error: 'The sign-up is gone.' });
        const sent = vi.fn();
        setRunningTurnsForTests([]);
        stubWithFlags({ featureFlags: flags(true), providerSignup: { start, resend, sent } });
        render(
          <CatalogProviderCard
            entry={entry}
            run={{
              catalogId: entry.id,
              sessionId: 'chat-1',
              startedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
              unsent: true,
            }}
          />
        );
        fireEvent.click(screen.getByRole('button', { name: 'Send it' }));
        expect((await screen.findByText('The sign-up is gone.')).closest('[role="alert"]')).toBeTruthy();
        expect(chatSend.requestChatSend).not.toHaveBeenCalled();
        expect(sent).not.toHaveBeenCalled();
      });

      const run = (patch: Partial<SignupRunRecord> = {}): SignupRunRecord => ({
        catalogId: entry.id,
        sessionId: 'chat-1',
        startedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
        ...patch,
      });
      const waiting = (reason: string): SignupRunRecord =>
        run({
          lastReport: {
            step: 'verification',
            status: 'waiting',
            reason,
            next: 'Send the code.',
            at: new Date().toISOString(),
          },
        });

      beforeEach(() => setRunningTurnsForTests([]));

      it('shows a waiting run with its next step and opens the chat', async () => {
        stubWithFlags({
          featureFlags: flags(true),
          providerSignup: { start },
        });
        render(<CatalogProviderCard entry={entry} run={waiting('It needs a code.')} />);
        expect(screen.getByText('The agent needs you in the sign-up chat: It needs a code.')).toBeTruthy();
        expect(screen.getByText('Send the code.')).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: 'Open the chat' }));
        expect(chatSend.requestChatOpen).toHaveBeenCalledWith('chat-1');
      });

      it('shows running while a turn runs in the run chat', () => {
        setRunningTurnsForTests([{ requestId: 'r', sessionIds: ['other', 'chat-1'] } as never]);
        render(<CatalogProviderCard entry={entry} run={waiting('It needs a code.')} />);
        expect(screen.getByText('The agent is signing you up: Email verification.')).toBeTruthy();
        expect(screen.queryByRole('button', { name: 'Open the chat' })).toBeNull();
      });

      it('shows a stopped run without a report and offers the chat', () => {
        render(<CatalogProviderCard entry={entry} run={run()} />);
        expect(
          screen.getByText('The sign-up stopped without saying why. Open the chat to see what happened.')
        ).toBeTruthy();
        expect(screen.getByRole('button', { name: 'Open the chat' })).toBeTruthy();
      });

      it('shows no stopped line or Open the chat when the slot is already configured', () => {
        render(<CatalogProviderCard entry={entry} run={run()} status={{ configured: true } as never} />);
        expect(screen.queryByText(/The sign-up stopped/)).toBeNull();
        expect(screen.queryByRole('button', { name: 'Open the chat' })).toBeNull();
      });

      it('shows a running line when the slot is configured', () => {
        setRunningTurnsForTests([{ requestId: 'r', sessionIds: ['chat-1'] } as never]);
        render(<CatalogProviderCard entry={entry} run={run()} status={{ configured: true } as never} />);
        expect(screen.getByText('The agent is starting the sign-up.')).toBeTruthy();
      });

      it('shows a connected run, with no Not tried yet line and no Open the chat', () => {
        render(<CatalogProviderCard entry={entry} run={run({ connectedAt: new Date().toISOString() })} />);
        expect(screen.getByText("The agent's sign-up connected this key.")).toBeTruthy();
        expect(screen.queryByText('Not tried yet.')).toBeNull();
        expect(screen.queryByRole('button', { name: 'Open the chat' })).toBeNull();
      });

      it('renders markup in a reason as literal text', () => {
        const reason = 'Open <a href="x">y</a> now';
        const { container } = render(<CatalogProviderCard entry={entry} run={waiting(reason)} />);
        expect(screen.getByText(`The agent needs you in the sign-up chat: ${reason}`)).toBeTruthy();
        expect(container.querySelector('a')).toBeNull();
      });

      it('shows run lines but no start button while the flag is off', async () => {
        stubWithFlags({
          featureFlags: flags(false),
          providerSignup: { start },
        });
        render(<CatalogProviderCard entry={entry} run={waiting('It needs a code.')} />);
        await waitFor(() => expect(flagsGet()).toHaveBeenCalled());
        expect(screen.getByText('The agent needs you in the sign-up chat: It needs a code.')).toBeTruthy();
        expect(screen.queryByRole('button', { name: 'Have the agent sign me up' })).toBeNull();
      });

      it('flips a run with no report from starting to stopped when the 2-minute window ends', () => {
        vi.useFakeTimers();
        try {
          render(<CatalogProviderCard entry={entry} run={run({ startedAt: new Date().toISOString() })} />);
          expect(screen.getByText('The agent is starting the sign-up.')).toBeTruthy();
          act(() => {
            vi.advanceTimersByTime(2 * 60_000 + 1);
          });
          expect(
            screen.getByText('The sign-up stopped without saying why. Open the chat to see what happened.')
          ).toBeTruthy();
        } finally {
          vi.useRealTimers();
        }
      });
    });

    it('stays off when the bridge throws or has no change listener', async () => {
      const get = vi.fn(() => {
        throw new Error('no bridge');
      });
      stubWithFlags({ featureFlags: { get, onChanged: undefined }, providerSignup: { start } });
      render(<CatalogProviderCard entry={entry} />);
      expect(screen.queryByRole('button', { name: 'Have the agent sign me up' })).toBeNull();
      stubWithFlags({ featureFlags: { get, onChanged: vi.fn((): (() => void) => () => undefined) } });
      render(<CatalogProviderCard entry={entry} />);
      expect(screen.queryByRole('button', { name: 'Have the agent sign me up' })).toBeNull();
    });
  });
});
