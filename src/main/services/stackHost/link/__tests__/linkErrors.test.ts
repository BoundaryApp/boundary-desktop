import { describe, expect, it } from 'vitest';
import { linkFailureReason, StackLinkError } from '../linkErrors';

describe('linkFailureReason', () => {
  it('maps PEER_NOT_FOUND, PEER_CONNECTION_FAILED, TIMEOUT and a hole punch code to the three reasons', () => {
    expect(linkFailureReason('PEER_NOT_FOUND')).toBe('listener_not_found');
    expect(linkFailureReason('PEER_CONNECTION_FAILED')).toBe('listener_refused');
    expect(linkFailureReason('TIMEOUT')).toBe('listener_unreachable');
    expect(linkFailureReason('HOLEPUNCH_ABORTED')).toBe('listener_unreachable');
    expect(linkFailureReason('')).toBe('listener_unreachable');
  });

  it('carries the reason and the DHT code on the error', () => {
    const error = new StackLinkError('listener_refused', 'PEER_CONNECTION_FAILED');
    expect(error.reason).toBe('listener_refused');
    expect(error.code).toBe('PEER_CONNECTION_FAILED');
    expect(error).toBeInstanceOf(Error);
  });
});
