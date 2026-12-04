import React from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ALL_STACK_CAPABILITIES, STACK_CAPABILITY_MISSING_TEXT, type StackHostCapabilities } from '../../../shared/stackCapabilities';
import { stubElectronAPI } from '../../__tests__/electronApiFake';
import { resetIpcStoresForTests } from '../../lib/ipcStore';
import { StackCapabilityNote, useStackCapability } from '../stackCapabilities';

const SSH: StackHostCapabilities = { hostFolders: false, hostCallbacks: false, provision: false, engineControl: false };

/** Shows the callbacks note while the stack host lacks them, as a feature panel does. */
const Panel: React.FC = () =>
  useStackCapability('hostCallbacks') ? <p>Callbacks reach this computer</p> : <StackCapabilityNote capability="hostCallbacks" />;

describe('useStackCapability', () => {
  afterEach(() => {
    cleanup();
    resetIpcStoresForTests();
  });

  it("follows main's change event after its first answer", async () => {
    let changed: (capabilities: StackHostCapabilities) => void = () => undefined;
    stubElectronAPI({
      assistantStack: {
        getCapabilities: async () => SSH,
        onCapabilitiesChanged: (fn: (capabilities: StackHostCapabilities) => void) => {
          changed = fn;
          return (): void => undefined;
        },
      },
    });
    render(<Panel />);
    expect(await screen.findByText(STACK_CAPABILITY_MISSING_TEXT.hostCallbacks)).toBeTruthy();
    act(() => changed({ ...SSH, hostCallbacks: true }));
    expect(screen.getByText('Callbacks reach this computer')).toBeTruthy();
    act(() => changed(SSH));
    expect(screen.getByText(STACK_CAPABILITY_MISSING_TEXT.hostCallbacks)).toBeTruthy();
  });

  it('counts every capability as present until main answers', () => {
    stubElectronAPI({ assistantStack: { getCapabilities: () => new Promise<never>(() => undefined) } });
    render(<Panel />);
    expect(screen.getByText('Callbacks reach this computer')).toBeTruthy();
    expect(ALL_STACK_CAPABILITIES.hostCallbacks).toBe(true);
  });
});
