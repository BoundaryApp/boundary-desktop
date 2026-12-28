import React from 'react';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import type {
  CodingAccessRequestEvent,
  CodingFoldersResult,
} from '../../../../shared/types/codingFolders';

const grantCodingFolder = vi.fn();
const createCodingFolder = vi.fn();
const addSourceFolder = vi.fn();
const setProjectFolderCoding = vi.fn();
const codingAgentBusy = vi.fn();
const newCodingFolderDefaults = vi.fn();
let accessListener: ((event: CodingAccessRequestEvent) => void) | null = null;
let clearedListener: ((event: { id: string }) => void) | null = null;
const listAccessRequests = vi.fn<(sessionId: string) => Promise<CodingAccessRequestEvent[]>>(async () => []);
const settleAccessRequest = vi.fn<(payload: { id: string }) => Promise<void>>(async () => undefined);

stubElectronAPI({
  codingFolders: {
    grant: (...args: unknown[]) => grantCodingFolder(...args),
    createFolder: (...args: unknown[]) => createCodingFolder(...args),
    setProjectFolder: (...args: unknown[]) => setProjectFolderCoding(...args),
    busy: (...args: unknown[]) => codingAgentBusy(...args),
    newFolderDefaults: (...args: unknown[]) => newCodingFolderDefaults(...args),
    list: async (): Promise<CodingFoldersResult> => ({ success: true, managed: true, grants: [] }),
    onProgress: () => (): void => undefined,
    onAccessRequest: (callback: (event: CodingAccessRequestEvent) => void) => {
      accessListener = callback;
      return () => {
        accessListener = null;
      };
    },
    onAccessRequestCleared: (callback: (event: { id: string }) => void) => {
      clearedListener = callback;
      return () => {
        clearedListener = null;
      };
    },
    listAccessRequests: (sessionId: string) => listAccessRequests(sessionId),
    settleAccessRequest: (payload: { id: string }) => settleAccessRequest(payload),
  },
  projects: {
    addSourceFolder: (...args: unknown[]) => addSourceFolder(...args),
  },
});

import { CodingAccessInterrupt, followUpFor } from '../CodingAccessInterrupt';
import { useCodingAccessRequests } from '../useCodingAccessRequests';
import { identitySameChat } from '../chatIdentity';
import { resetCodingFoldersStoreForTests } from '../codingFoldersStore';
import { CODING_COPY } from '../codingCopy';

const repo = '/Users/ada/Code/contact-api';

function request(partial: Partial<CodingAccessRequestEvent> = {}): CodingAccessRequestEvent {
  return {
    id: 'a1',
    sessionId: 's1',
    requestId: 'r1',
    hostPath: repo,
    name: 'contact-api',
    exists: true,
    isGit: true,
    projectId: 'p1',
    projectFolderId: null,
    projectFolderName: null,
    refuseMessage: null,
    ...partial,
  };
}

function renderCard(partial: Partial<CodingAccessRequestEvent> = {}) {
  const onResolved = vi.fn();
  render(
    <CodingAccessInterrupt
      request={request(partial)}
      projectName="Portfolio"
      queueSize={1}
      onResolved={onResolved}
    />
  );
  return { onResolved };
}

describe('CodingAccessInterrupt', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetCodingFoldersStoreForTests();
    codingAgentBusy.mockResolvedValue({ busy: false, sessions: [] });
    newCodingFolderDefaults.mockResolvedValue({
      defaultParent: '/Users/ada/Code',
      gitAvailable: true,
      managed: true,
    });
    grantCodingFolder.mockImplementation(async (payload: { hostPath: string }) => ({
      success: true,
      managed: true,
      grants: [{ resource: payload.hostPath }],
    }));
    createCodingFolder.mockImplementation(async (payload: { parent: string; name: string }) => ({
      success: true,
      managed: true,
      grants: [],
      hostPath: `${payload.parent}/${payload.name}`,
    }));
    addSourceFolder.mockResolvedValue({ success: true });
  });

  it('names a folder on a Windows host by its last part', () => {
    renderCard({ hostPath: 'C:\\Users\\ada\\Code\\contact-api' });
    expect(screen.getByText('Let the coding agent work in contact-api?')).toBeTruthy();
  });

  it('grants an existing repo from the chat, lists it in the project, and sends the follow-up', async () => {
    const { onResolved } = renderCard();
    expect(screen.getByText('Let the coding agent work in contact-api?')).toBeTruthy();
    expect(screen.queryByText(/make coding-root-add/)).toBeNull();
    for (const line of [CODING_COPY.summary, CODING_COPY.envHidden, CODING_COPY.everyProject]) {
      expect(screen.getByText(line)).toBeTruthy();
    }
    expect(screen.getByText(`${CODING_COPY.restart}.`)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Add to Portfolio for coding' }));
    await waitFor(() => expect(onResolved).toHaveBeenCalledWith(followUpFor(repo, false)));
    expect(grantCodingFolder).toHaveBeenCalledWith({
      projectId: 'p1',
      hostPath: repo,
      origin: 'chat',
      stopRunningTask: false,
    });
    expect(addSourceFolder).toHaveBeenCalledWith({ projectId: 'p1', hostPath: repo });
  });

  it('turns on a project folder’s own coding switch instead of adding a grant', async () => {
    setProjectFolderCoding.mockResolvedValue({ success: true, managed: true, grants: [] });
    const { onResolved } = renderCard({
      hostPath: '/Users/ada/Projects/portfolio',
      name: 'portfolio',
      projectFolderId: 'p2',
      projectFolderName: 'Portfolio',
    });
    expect(screen.getByText('Let the coding agent work in Portfolio’s folder?')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Allow coding' }));
    await waitFor(() => expect(onResolved).toHaveBeenCalled());
    expect(setProjectFolderCoding).toHaveBeenCalledWith({
      projectId: 'p2',
      enabled: true,
      stopRunningTask: false,
    });
    expect(grantCodingFolder).not.toHaveBeenCalled();
    expect(addSourceFolder).not.toHaveBeenCalled();
  });

  it('offers to wait when a coding task is running', async () => {
    codingAgentBusy.mockResolvedValue({ busy: true, sessions: ['Fix header layout'] });
    renderCard();
    fireEvent.click(screen.getByRole('button', { name: 'Add to Portfolio for coding' }));
    expect(await screen.findByRole('button', { name: 'Add when it finishes' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Stop task and add' })).toBeTruthy();
    expect(grantCodingFolder).not.toHaveBeenCalled();
  });

  it('can still be dismissed while a queued grant waits for the coding task', async () => {
    codingAgentBusy.mockResolvedValue({ busy: true, sessions: ['Fix header layout'] });
    const { onResolved } = renderCard();
    fireEvent.click(screen.getByRole('button', { name: 'Add to Portfolio for coding' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Add when it finishes' }));
    // The task never finishes in this test, so the queue never runs the grant.
    const notNow = await screen.findByRole('button', { name: 'Not now' });
    await waitFor(() => expect((notNow as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(notNow);
    expect(onResolved).toHaveBeenCalledWith(null);
    expect(grantCodingFolder).not.toHaveBeenCalled();
  });

  it('sends the follow-up when a queued grant runs while the card is still shown', async () => {
    codingAgentBusy
      .mockResolvedValueOnce({ busy: true, sessions: ['Fix header layout'] })
      .mockResolvedValue({ busy: false, sessions: [] });
    const { onResolved } = renderCard();
    fireEvent.click(screen.getByRole('button', { name: 'Add to Portfolio for coding' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Add when it finishes' }));
    await waitFor(() => expect(onResolved).toHaveBeenCalledWith(followUpFor(repo, false)));
  });

  it('creates a missing folder with a git repo and grants it', async () => {
    const { onResolved } = renderCard({
      hostPath: '/Users/ada/Code/portfolio-landing',
      name: 'portfolio-landing',
      exists: false,
      isGit: false,
    });
    expect(
      screen.getByText('Create portfolio-landing and let the coding agent work there?')
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Create and add for coding' }));
    await waitFor(() =>
      expect(onResolved).toHaveBeenCalledWith(
        followUpFor('/Users/ada/Code/portfolio-landing', true)
      )
    );
    expect(createCodingFolder).toHaveBeenCalledWith({
      projectId: 'p1',
      parent: '/Users/ada/Code',
      name: 'portfolio-landing',
      initGit: true,
      grant: true,
      stopRunningTask: false,
    });
  });

  it('only explains a refused folder', () => {
    const { onResolved } = renderCard({ refuseMessage: 'Your home folder is too broad.' });
    expect(screen.getByText('Hermes asked for a folder Boundary won’t share')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /for coding/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(onResolved).toHaveBeenCalledWith(null);
  });

  it('declines without sending anything', () => {
    const { onResolved } = renderCard();
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    expect(onResolved).toHaveBeenCalledWith(null);
    expect(grantCodingFolder).not.toHaveBeenCalled();
  });

  it('keeps the card with the error when the grant fails', async () => {
    grantCodingFolder.mockResolvedValue({
      success: false,
      managed: true,
      grants: [],
      error: 'The coding agent can’t open /Users/ada/Code/contact-api yet.',
    });
    const { onResolved } = renderCard();
    fireEvent.click(screen.getByRole('button', { name: 'Add to Portfolio for coding' }));
    expect(await screen.findByText(/can’t open/)).toBeTruthy();
    expect(onResolved).not.toHaveBeenCalled();
  });
});

describe('useCodingAccessRequests', () => {
  beforeEach(() => {
    listAccessRequests.mockReset().mockResolvedValue([]);
    settleAccessRequest.mockReset().mockResolvedValue(undefined);
  });

  it('shows this chat’s requests, and an answer drops it at once and tells main', async () => {
    const { result } = renderHook(() => useCodingAccessRequests('s1', identitySameChat));
    act(() => {
      accessListener?.(request());
      accessListener?.(request({ id: 'a3', sessionId: 'other' }));
    });
    expect(result.current.request?.id).toBe('a1');
    expect(result.current.queueSize).toBe(1);
    act(() => result.current.resolve(result.current.request!));
    expect(result.current.request).toBeNull();
    expect(settleAccessRequest).toHaveBeenCalledWith({ id: 'a1' });
    await act(async () => undefined);
  });

  it('lists what main holds on mount, and drops one answered in another view', async () => {
    listAccessRequests.mockResolvedValue([request()]);
    const { result } = renderHook(() => useCodingAccessRequests('s1', identitySameChat));
    await waitFor(() => expect(result.current.request?.id).toBe('a1'));
    expect(listAccessRequests).toHaveBeenCalledWith('s1');
    act(() => clearedListener?.({ id: 'a1' }));
    expect(result.current.request).toBeNull();
  });

  it('keeps the same request object when a list repeats it, so the card keeps its edits', async () => {
    const live = request();
    let answer: (held: CodingAccessRequestEvent[]) => void = () => undefined;
    listAccessRequests.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const { result } = renderHook(() => useCodingAccessRequests('s1', identitySameChat));
    act(() => accessListener?.(live));
    await act(async () => answer([request()]));
    expect(result.current.request).toBe(live);
    expect(result.current.queueSize).toBe(1);
  });

  it('takes the listed copy of a request that came under an id this view doesn’t know', async () => {
    let answer: (held: CodingAccessRequestEvent[]) => void = () => undefined;
    listAccessRequests.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const { result } = renderHook(() => useCodingAccessRequests('s1', identitySameChat));
    act(() => accessListener?.(request({ sessionId: 'runtime-1' })));
    expect(result.current.request).toBeNull();
    await act(async () => answer([request()]));
    expect(result.current.request?.id).toBe('a1');
  });

  it('drops a request whose project is no longer known (ADR 0067 §7)', () => {
    const { result } = renderHook(() =>
      useCodingAccessRequests('s1', identitySameChat, new Set(['p1']))
    );
    act(() => {
      accessListener?.(request({ projectId: 'gone' }));
    });
    expect(result.current.request).toBeNull();
  });

  it('keeps a request with no project, and one whose project is still known', () => {
    const { result } = renderHook(() =>
      useCodingAccessRequests('s1', identitySameChat, new Set(['p1']))
    );
    act(() => {
      accessListener?.(request({ id: 'a1', projectId: null }));
      accessListener?.(request({ id: 'a2', requestId: 'r2', projectId: 'p1' }));
    });
    expect(result.current.request?.id).toBe('a1');
    expect(result.current.queueSize).toBe(2);
  });

  it('drops nothing until the project list has loaded, then drops a removed project', () => {
    const { result, rerender } = renderHook(
      ({ known }: { known: ReadonlySet<string> }) => useCodingAccessRequests('s1', identitySameChat, known),
      { initialProps: { known: new Set<string>() } }
    );
    act(() => {
      accessListener?.(request({ projectId: 'p1' }));
    });
    expect(result.current.request?.id).toBe('a1');
    rerender({ known: new Set(['p1']) });
    expect(result.current.request?.id).toBe('a1');
    rerender({ known: new Set<string>() });
    expect(result.current.request).toBeNull();
  });
});
