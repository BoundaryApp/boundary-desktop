import { describe, expect, it } from 'vitest';
import {
  APPROVAL_TIMEOUT_MS,
  BRIDGE_CALL_TIMEOUT_MS,
  HERMES_BRIDGE_CALL_TIMEOUT_S,
  HOST_CALL_BUDGET_MS,
} from '../callTimeouts';

describe('host bridge call timeouts', () => {
  it('runs out in order: approval, host call, bridge, Hermes', () => {
    expect(APPROVAL_TIMEOUT_MS).toBeLessThan(HOST_CALL_BUDGET_MS);
    expect(HOST_CALL_BUDGET_MS).toBeLessThan(BRIDGE_CALL_TIMEOUT_MS);
    expect(BRIDGE_CALL_TIMEOUT_MS).toBeLessThan(HERMES_BRIDGE_CALL_TIMEOUT_S * 1000);
  });
});
