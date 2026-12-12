import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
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

// CR 0055: a skill write Hermes staged waits above the composer for Save or Don't save.
describe('the skill-write card in a mounted chat', () => {
  beforeEach(() => {
    ({ bridge } = installChatBridge('s1'));
    setStackCapabilitiesForTests({ hostCallbacks: false });
  });
  afterEach(() => {
    cleanup();
    resetIpcStoresForTests();
    expect(bridge.unfaked).toEqual([]);
  });

  it('shows a staged write and says how to use the skill once saved', async () => {
    render(<Chat />);
    expect(await screen.findByRole('textbox')).toBeTruthy();
    await act(() =>
      bridge.emit('hermes-chat:skill-write', {
        pendingId: 'ab12cd34',
        sessionId: 's1',
        requestId: 'r-1',
        readWeb: false,
        unreadableOps: 0,
        stagedAt: 1,
        ops: [{ action: 'create', name: 'tidy-desk', content: '---\nname: tidy-desk\n---\nbody' }],
      })
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/Saved tidy-desk\. Type/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });
});
