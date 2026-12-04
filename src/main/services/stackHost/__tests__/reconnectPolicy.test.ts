import { describe, expect, it } from 'vitest';
import { RECONNECT_DELAYS_MS, reconnectDelayMs, stopsReconnecting } from '../reconnectPolicy';
import type { SshStackSelectionFailure } from '../stackHostSelection';

describe('reconnectPolicy', () => {
  it('waits 1, 2, 5 and 10 s, then 30 s for every later attempt', () => {
    expect(RECONNECT_DELAYS_MS).toEqual([1000, 2000, 5000, 10000, 30000]);
    expect([0, 1, 2, 3, 4, 5, 50].map(reconnectDelayMs)).toEqual([1000, 2000, 5000, 10000, 30000, 30000, 30000]);
  });

  it.each<SshStackSelectionFailure>([
    'host_key_changed',
    'host_key_unconfirmed',
    'key_unavailable',
    'auth_failed',
    'listener_refused',
    'needs_install',
    'needs_upgrade',
    'not_a_stack',
  ])('stops on %s', (reason) => {
    expect(stopsReconnecting(reason)).toBe(true);
  });

  it('stops on a stack host failure other than a stopped engine', () => {
    expect(stopsReconnecting('host_failed', 'script_missing')).toBe(true);
    expect(stopsReconnecting('host_failed')).toBe(true);
    expect(stopsReconnecting('host_failed', 'engine_down')).toBe(false);
  });

  it.each<SshStackSelectionFailure>(['connect_failed', 'listener_not_found', 'listener_unreachable'])(
    'retries %s',
    (reason) => {
      expect(stopsReconnecting(reason)).toBe(false);
    }
  );
});
