import { renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { stubElectronAPI } from '../../../__tests__/electronApiFake';
import { PROVIDER_CATALOG } from '../../../../shared/providerCatalog';
import type { SignupRunRecord } from '../../../../shared/providerSignupRuns';
import { newestRuns, useSignupRuns } from '../useSignupRuns';

const id = PROVIDER_CATALOG[0].id;
const now = Date.parse('2026-11-25T12:00:00Z');
const at = (hoursAgo: number) => new Date(now - hoursAgo * 3_600_000).toISOString();
const run = (sessionId: string, hoursAgo: number): SignupRunRecord => ({
  catalogId: id,
  sessionId,
  startedAt: at(hoursAgo),
});

describe('newestRuns', () => {
  it('keeps the newest run per provider and drops runs over 24 hours old', () => {
    expect(newestRuns([run('old', 5), run('new', 1)], now)[id]?.sessionId).toBe('new');
    expect(newestRuns([run('stale', 25)], now)[id]).toBeUndefined();
  });
});

describe('useSignupRuns', () => {
  it('loads runs and refreshes on change', async () => {
    const fresh: SignupRunRecord = {
      catalogId: id,
      sessionId: 'chat-1',
      startedAt: new Date().toISOString(),
    };
    const runs = vi.fn().mockResolvedValue([fresh]);
    let changed: () => void = () => undefined;
    const onChanged = vi.fn((listener: () => void): (() => void) => {
      changed = listener;
      return () => undefined;
    });
    stubElectronAPI({ providerSignup: { runs, onChanged } });
    const { result } = renderHook(() => useSignupRuns());
    await waitFor(() => expect(result.current[id]?.sessionId).toBe('chat-1'));
    runs.mockResolvedValue([]);
    changed();
    await waitFor(() => expect(runs).toHaveBeenCalledTimes(2));
  });

  it('unsubscribes on unmount and ignores a runs() result that arrives after it', async () => {
    const off = vi.fn();
    let resolve: (value: SignupRunRecord[]) => void = () => undefined;
    const runs = vi.fn(
      () =>
        new Promise<SignupRunRecord[]>((r) => {
          resolve = r;
        })
    );
    stubElectronAPI({ providerSignup: { runs, onChanged: vi.fn((): (() => void) => off) } });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { unmount } = renderHook(() => useSignupRuns());
    unmount();
    expect(off).toHaveBeenCalledTimes(1);
    resolve([{ catalogId: id, sessionId: 'late', startedAt: new Date().toISOString() }]);
    await Promise.resolve();
    await Promise.resolve();
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });
});
