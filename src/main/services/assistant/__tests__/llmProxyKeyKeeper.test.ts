import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  __resetLlmProxyKeeperForTests,
  checkLlmProxyUpstream,
  keepLlmProxyUpstream,
  noteLlmProxyPushed,
  proxyNeedsPush,
} from '../llmProxyKeyKeeper';

const upstream = { url: 'https://openrouter.ai/api/v1', apiKey: 'sk-or-secret' };

/**
 * A proxy that reports boot_id and pushed, as the pinned stack's does. `restart()` gives it a new
 * boot_id and forgets every push, as a new process would. `postStatus` other than 200 refuses
 * pushes, and `malformed` drops boot_id from every answer.
 */
function bootingProxy({ postStatus = 200, malformed = false } = {}) {
  let boot = 1;
  let pushed = false;
  const pushes: unknown[] = [];
  const view = () => {
    const route = { url: upstream.url, api_key_set: pushed, pushed };
    return JSON.stringify({
      chat: route,
      lightrag: route,
      embed: { url: '', api_key_set: false, pushed: false },
      ...(malformed ? {} : { proxy: { boot_id: `boot-${boot}`, started_at: 1_791_331_200 + boot } }),
    });
  };
  const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      pushes.push(JSON.parse(String(init.body)));
      if (postStatus !== 200) return new Response('no', { status: postStatus });
      pushed = true;
    }
    return new Response(view(), { status: 200 });
  });
  return {
    fetchImpl: fetchImpl as unknown as typeof fetch,
    pushes,
    restart() {
      boot += 1;
      pushed = false;
    },
  };
}

afterEach(() => {
  __resetLlmProxyKeeperForTests();
  vi.useRealTimers();
});

describe('llmProxyKeyKeeper', () => {
  it('pushes the key to a proxy that started without it', async () => {
    const proxy = bootingProxy();
    keepLlmProxyUpstream(
      () => ({ baseUrl: 'http://127.0.0.1:4001', token: 't', fetchImpl: proxy.fetchImpl }),
      upstream
    );
    expect(await checkLlmProxyUpstream()).toBe('repushed');
    expect(proxy.pushes).toEqual([
      {
        chat: { url: upstream.url, api_key: 'sk-or-secret' },
        lightrag: { url: upstream.url, api_key: 'sk-or-secret' },
      },
    ]);
  });

  it('reports an unreachable proxy, a failed push and a status without boot_id', async () => {
    const down = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    keepLlmProxyUpstream(() => ({ baseUrl: 'http://127.0.0.1:4001', token: 't', fetchImpl: down }), upstream);
    expect(await checkLlmProxyUpstream()).toBe('unreachable');

    const refusing = bootingProxy({ postStatus: 401 });
    keepLlmProxyUpstream(
      () => ({ baseUrl: 'http://127.0.0.1:4001', token: 't', fetchImpl: refusing.fetchImpl }),
      upstream
    );
    expect(await checkLlmProxyUpstream()).toBe('failed');

    const malformed = bootingProxy({ malformed: true });
    keepLlmProxyUpstream(
      () => ({ baseUrl: 'http://127.0.0.1:4001', token: 't', fetchImpl: malformed.fetchImpl }),
      upstream
    );
    expect(await checkLlmProxyUpstream()).toBe('failed');
    expect(malformed.pushes).toEqual([]);
  });

  it('does nothing before anything is kept, or without a token', async () => {
    expect(await checkLlmProxyUpstream()).toBe('idle');
    keepLlmProxyUpstream(() => null, upstream);
    expect(await checkLlmProxyUpstream()).toBe('idle');
  });

  it('checks on an interval', async () => {
    vi.useFakeTimers();
    const proxy = bootingProxy();
    keepLlmProxyUpstream(
      () => ({ baseUrl: 'http://127.0.0.1:4001', token: 't', fetchImpl: proxy.fetchImpl }),
      upstream,
      1_000
    );
    expect(proxy.pushes).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(proxy.pushes).toHaveLength(1);
  });

  it('decides from boot_id and pushed', () => {
    const status = (bootId: string, pushed: boolean) => ({
      chat: { url: 'anything', apiKeySet: false, pushed },
      lightrag: { url: 'anything', apiKeySet: false, pushed },
      embed: { url: '', apiKeySet: false, pushed: false },
      proxy: { bootId, startedAt: 0 },
    });
    // Same process, both routes pushed: fine even though no key or URL matches.
    expect(proxyNeedsPush(status('a', true), 'a')).toBe(false);
    // Restarted.
    expect(proxyNeedsPush(status('b', true), 'a')).toBe(true);
    expect(proxyNeedsPush(status('a', false), 'a')).toBe(true);
    // None of our pushes has landed yet; whatever is there may be someone else's.
    expect(proxyNeedsPush(status('a', true), undefined)).toBe(true);
  });

  it('pushes again after a restart, and only then', async () => {
    const proxy = bootingProxy();
    keepLlmProxyUpstream(() => ({ baseUrl: 'http://127.0.0.1:4001', token: 't', fetchImpl: proxy.fetchImpl }), {
      url: upstream.url,
      apiKey: '',
    });
    // A keyless upstream: the first check pushes, later ones leave it alone.
    expect(await checkLlmProxyUpstream()).toBe('repushed');
    expect(await checkLlmProxyUpstream()).toBe('ok');
    expect(await checkLlmProxyUpstream()).toBe('ok');
    proxy.restart();
    expect(await checkLlmProxyUpstream()).toBe('repushed');
    expect(await checkLlmProxyUpstream()).toBe('ok');
    expect(proxy.pushes).toHaveLength(2);
  });

  it('takes the boot_id from the push made during a model change', async () => {
    const proxy = bootingProxy();
    keepLlmProxyUpstream(
      () => ({ baseUrl: 'http://127.0.0.1:4001', token: 't', fetchImpl: proxy.fetchImpl }),
      upstream
    );
    await proxy.fetchImpl('x', { method: 'POST', body: '{}' });
    noteLlmProxyPushed({
      chat: { url: upstream.url, apiKeySet: true, pushed: true },
      lightrag: { url: upstream.url, apiKeySet: true, pushed: true },
      embed: { url: '', apiKeySet: false, pushed: false },
      proxy: { bootId: 'boot-1', startedAt: 0 },
    });
    expect(await checkLlmProxyUpstream()).toBe('ok');
    expect(proxy.pushes).toHaveLength(1);
  });
});
