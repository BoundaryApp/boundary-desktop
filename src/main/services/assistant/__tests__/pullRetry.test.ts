import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PULL_RETRY_DELAYS_MS, isTransientPullError, withPullRetry } from '../pullRetry';

// The failure seen starting a build while Docker Hub was slow to answer.
const TLS_TIMEOUT =
  'Compose exited with code 1: {"error":true,"message":"Error response from daemon: Head \\"https://registry-1.docker.io/v2/searxng/searxng/manifests/2026.10.24-ef0ec03da\\": net/http: TLS handshake timeout"}';

describe('isTransientPullError', () => {
  it.each([
    TLS_TIMEOUT,
    'Error response from daemon: Get "https://registry-1.docker.io/v2/": dial tcp 54.236.113.205:443: i/o timeout',
    'Get "https://production.cloudflare.docker.com/registry-v2/docker/registry/v2/blobs/sha256/ab/abc/data": read tcp 10.0.0.2:5555->104.16.1.1:443: read: connection reset by peer',
    'Error response from daemon: Get "https://registry-1.docker.io/v2/": net/http: request canceled while waiting for connection (Client.Timeout exceeded while awaiting headers)',
    'failed to copy: httpReadSeeker: failed open: unexpected status code https://ghcr.io/v2/x/y/blobs/sha256:abc: 503 Service Unavailable',
    'Error response from daemon: Get "https://registry-1.docker.io/v2/": dial tcp: lookup registry-1.docker.io: no such host',
    'failed to do request: Head "https://registry-1.docker.io/v2/library/python/manifests/3.12-alpine": dial tcp: lookup registry-1.docker.io on 127.0.0.11:53: server misbehaving',
    'error pulling image configuration: download failed after attempts=6: unexpected EOF',
  ])('matches a registry network failure: %s', (message) => {
    expect(isTransientPullError(new Error(message))).toBe(true);
  });

  it.each([
    'Compose exited with code 1: port is already allocated',
    'Error response from daemon: toomanyrequests: You have reached your pull rate limit.',
    'Error response from daemon: manifest for searxng/searxng:nope not found: manifest unknown',
    'Compose timed out after 20 minutes: TLS handshake timeout',
    'failed to set up container networking: network 8f4ecf11f50b not found',
    'no space left on device',
  ])('ignores other failures: %s', (message) => {
    expect(isTransientPullError(new Error(message))).toBe(false);
  });
});

describe('withPullRetry', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs once when it succeeds', async () => {
    const run = vi.fn().mockResolvedValue('ok');
    await expect(withPullRetry(run)).resolves.toBe('ok');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('waits, then retries a transient pull failure', async () => {
    const run = vi.fn().mockRejectedValueOnce(new Error(TLS_TIMEOUT)).mockResolvedValueOnce('ok');
    const onRetry = vi.fn();
    const result = withPullRetry(run, onRetry);

    await vi.advanceTimersByTimeAsync(0);
    expect(onRetry).toHaveBeenCalledWith(expect.any(Error), 1, PULL_RETRY_DELAYS_MS[0]);
    expect(run).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(PULL_RETRY_DELAYS_MS[0]);
    await expect(result).resolves.toBe('ok');
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('throws the last failure once the retries run out', async () => {
    const run = vi.fn().mockRejectedValue(new Error(TLS_TIMEOUT));
    const result = withPullRetry(run);
    const settled = expect(result).rejects.toThrow('TLS handshake timeout');

    for (const delay of PULL_RETRY_DELAYS_MS) await vi.advanceTimersByTimeAsync(delay);
    await settled;
    expect(run).toHaveBeenCalledTimes(PULL_RETRY_DELAYS_MS.length + 1);
  });

  it('stops retrying when a later failure is not transient', async () => {
    const run = vi
      .fn()
      .mockRejectedValueOnce(new Error(TLS_TIMEOUT))
      .mockRejectedValueOnce(new Error('port is already allocated'));
    const result = withPullRetry(run);
    const settled = expect(result).rejects.toThrow('port is already allocated');

    await vi.advanceTimersByTimeAsync(PULL_RETRY_DELAYS_MS[0]);
    await settled;
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('does not retry other failures', async () => {
    const run = vi.fn().mockRejectedValue(new Error('toomanyrequests: rate limit'));
    await expect(withPullRetry(run)).rejects.toThrow('toomanyrequests');
    expect(run).toHaveBeenCalledTimes(1);
  });
});
