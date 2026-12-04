import React from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FakeBridge } from '../../../__tests__/fakeBridge';
import { HostedChatRuntime, installChatBridge, threadProps } from './threadHarness';
import { setStackCapabilitiesForTests } from '../../stackCapabilities';
import { resetIpcStoresForTests } from '../../../lib/ipcStore';

vi.mock('streamdown', () => import('../../../__tests__/streamdownMock'));
vi.mock('../InferenceChip', () => ({ InferenceChip: (): null => null }));
vi.mock('../ProjectPicker', () => ({ ProjectPicker: (): null => null }));

import { WorkbenchThread } from '../WorkbenchThread';

let bridge: FakeBridge;

const Chat: React.FC = () => (
  <HostedChatRuntime sessionId="s1">
    <WorkbenchThread {...threadProps({ sessionId: 's1', threadTitle: 'Hermes', agents: [] })} />
  </HostedChatRuntime>
);

// The fake main reports Boundary's tools as off, as the host bridge does when it never started.
describe("the chat's host tools note", () => {
  beforeEach(() => {
    ({ bridge } = installChatBridge('s1'));
  });
  afterEach(() => {
    cleanup();
    resetIpcStoresForTests();
    expect(bridge.unfaked).toEqual([]);
  });

  it('asks for a restart when the tools are off on a stack that can reach this computer', async () => {
    render(<Chat />);
    expect(await screen.findByText(/tools aren't running\. Restart Boundary to try again\./)).toBeTruthy();
  });

  it('says nothing on a stack on another computer, where the tools never start', async () => {
    setStackCapabilitiesForTests({ hostCallbacks: false });
    render(<Chat />);
    expect(await screen.findByRole('textbox')).toBeTruthy();
    // Let main's answer for the tools state arrive before checking that nothing shows.
    await act(async () => undefined);
    expect(screen.queryByText(/tools aren't running/)).toBeNull();
    expect(screen.queryByText(/Connecting Hermes to/)).toBeNull();
  });
});
