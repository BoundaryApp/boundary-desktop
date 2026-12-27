import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { excludingPoolBridge, poolBridge, poolState, QWEN_RANKING } from '../../../__tests__/confidentialFixtures';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import { resetIpcStoresForTests } from '../../../lib/ipcStore';
import { CONFIDENTIAL_COPY } from '../confidentialCopy';
import { PoolDetails } from '../PoolDetails';

async function mount(props: Partial<React.ComponentProps<typeof PoolDetails>> = {}, state = poolState()) {
  const confidential = poolBridge(state);
  stubElectronAPI({ confidential });
  const onShowConnections = vi.fn();
  render(<PoolDetails modelId="qwen" onShowConnections={onShowConnections} {...props} />);
  await act(async () => undefined);
  return { confidential, onShowConnections };
}

const list = (name: string) => within(screen.getByRole('list', { name }));

describe('PoolDetails', () => {
  beforeEach(() => resetIpcStoresForTests());

  it('lists who serves it, cheapest first, with level, price, a cost a turn, and next turn on the first', async () => {
    await mount();
    const serving = list('Who serves it').getAllByRole('listitem');
    expect(serving.map((row) => row.querySelector('b')?.firstChild?.textContent)).toEqual(['NEAR AI Cloud', 'Prem']);
    expect(serving[0].querySelector('b')?.textContent).toBe('NEAR AI Cloud · next turn');
    expect(serving[1].querySelector('b')?.textContent).toBe('Prem');
    expect(serving[0].textContent).toContain('Level B · $0.200 in · $2.00 out per million · cached $0.05');
    expect(serving[0].textContent).toContain('$0.012a turn');
    expect(serving[1].textContent).toContain('$0.015a turn');
    expect(screen.getByText(CONFIDENTIAL_COPY.turnNote)).toBeTruthy();
  });

  it('gives each provider that can’t serve it one reason, in main’s order', async () => {
    const confidential = poolBridge();
    confidential.rank.mockResolvedValue({
      ...QWEN_RANKING,
      excluded: [
        { providerId: 'chutes', reason: 'not-added' },
        { providerId: 'prem', reason: 'no-balance' },
      ],
    });
    stubElectronAPI({ confidential });
    render(<PoolDetails modelId="qwen" onShowConnections={vi.fn()} />);
    await act(async () => undefined);
    const out = list('Can’t serve it').getAllByRole('listitem');
    expect(out.map((row) => row.querySelector('b')?.textContent)).toEqual(['Chutes', 'Prem']);
    expect(out[0].textContent).toContain('Not added. Pools only use providers you add.');
    expect(out[1].textContent).toContain('Its balance is empty. It refuses requests until you top up.');
    expect(out.every((row) => row.querySelectorAll('.wb-inf-row-text > span').length === 1)).toBe(true);
  });

  it('shows the rules read-only, with a link that opens Connections', async () => {
    const { onShowConnections } = await mount();
    expect(screen.getByText('B · Hardware checked')).toBeTruthy();
    expect(screen.getByText('fp8, or not stated')).toBeTruthy();
    expect(screen.getByText('Level A or better')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Pool settings' })).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Change them in Connections' }));
    expect(onShowConnections).toHaveBeenCalledOnce();
  });

  it('gives each added provider a switch that excludes it for this model everywhere', async () => {
    const confidential = excludingPoolBridge();
    stubElectronAPI({ confidential });
    render(<PoolDetails modelId="qwen" onShowConnections={vi.fn()} />);
    await act(async () => undefined);
    // Chutes isn't added, so it has nothing to switch off.
    expect(screen.getAllByRole('switch').map((toggle) => toggle.getAttribute('aria-label'))).toEqual([
      'Use NEAR AI Cloud for Qwen 3.8 27B',
      'Use Prem for Qwen 3.8 27B',
    ]);
    expect(screen.getByText(/excludes it for Qwen 3.8 27B in every stack, project and chat/)).toBeTruthy();

    await act(async () => fireEvent.click(screen.getByRole('switch', { name: 'Use NEAR AI Cloud for Qwen 3.8 27B' })));
    expect(confidential.setSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({ chatFloor: 'B', excludedProviders: { qwen: ['near'] } })
    );
    const serving = list('Who serves it').getAllByRole('listitem');
    expect(serving).toHaveLength(1);
    expect(serving[0].querySelector('b')?.textContent).toBe('Prem · next turn');
    const out = list('Can’t serve it').getAllByRole('listitem');
    expect(out.map((row) => row.querySelector('b')?.textContent)).toEqual(['Chutes', 'NEAR AI Cloud']);
    expect(out[1].textContent).toContain('Excluded for this model.');
    expect(within(out[1]).getByRole('switch', { name: 'Use NEAR AI Cloud for Qwen 3.8 27B' }).getAttribute('aria-checked')).toBe(
      'false'
    );

    // Turning off the last one is allowed: nobody serves it, as with any pool nobody serves.
    await act(async () => fireEvent.click(screen.getByRole('switch', { name: 'Use Prem for Qwen 3.8 27B' })));
    expect(screen.getByText('No added provider serves this model now.')).toBeTruthy();
    expect(confidential.setSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({ excludedProviders: { qwen: ['near', 'prem'] } })
    );

    // Back on, and a model whose list empties leaves no trace in the settings.
    await act(async () => fireEvent.click(screen.getByRole('switch', { name: 'Use NEAR AI Cloud for Qwen 3.8 27B' })));
    await act(async () => fireEvent.click(screen.getByRole('switch', { name: 'Use Prem for Qwen 3.8 27B' })));
    expect(confidential.setSettings.mock.lastCall?.[0]).not.toHaveProperty('excludedProviders');
    expect(list('Who serves it').getAllByRole('listitem')).toHaveLength(2);
  });

  it('ranks for a private project, and again when the pool’s state changes', async () => {
    const { confidential } = await mount({ privateProject: true, projectFloor: 'B' });
    expect(confidential.rank).toHaveBeenCalledWith({ modelId: 'qwen', privateProject: true, projectFloor: 'B' });
    const calls = confidential.rank.mock.calls.length;
    const listener = (window.electronAPI.confidential.onState as unknown as { mock: { calls: [(s: unknown) => void][] } })
      .mock.calls[0][0];
    await act(async () => listener(poolState()));
    expect(confidential.rank.mock.calls.length).toBeGreaterThan(calls);
  });

  it('shows a placeholder, not an error, while the ranking loads', async () => {
    const confidential = poolBridge();
    confidential.rank.mockReturnValue(new Promise(() => undefined));
    stubElectronAPI({ confidential });
    render(<PoolDetails modelId="qwen" onShowConnections={vi.fn()} />);
    await act(async () => undefined);
    expect(screen.getByText('Finding who serves it…')).toBeTruthy();
    expect(screen.queryByText(/can serve now/)).toBeNull();
  });
});
