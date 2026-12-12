import { describe, expect, it, vi } from 'vitest';
import { checkServiceKey } from '../serviceKeyCheck';

const answering = (status: number) => vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response('{}', { status }));

describe('checkServiceKey', () => {
  it('sends an MCP initialize with the key to the URL the stack registers', async () => {
    const fetchImpl = answering(200);
    await expect(checkServiceKey('https://crm.example.com/mcp', 'own-ro', fetchImpl as unknown as typeof fetch)).resolves.toBe('ok');
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe('https://crm.example.com/mcp?mode=meta');
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', headers: { Authorization: 'Bearer own-ro' } });
    expect(JSON.parse(init!.body as string)).toMatchObject({ method: 'initialize' });
  });

  it('reads 401 and 403 as refused, and any other answer or none as unreachable', async () => {
    const check = (fetchImpl: unknown) => checkServiceKey('https://crm.example.com/mcp', 'k', fetchImpl as typeof fetch);
    await expect(check(answering(401))).resolves.toBe('refused');
    await expect(check(answering(403))).resolves.toBe('refused');
    await expect(check(answering(502))).resolves.toBe('unreachable');
    await expect(check(vi.fn(async () => Promise.reject(new TypeError('fetch failed'))))).resolves.toBe('unreachable');
  });
});
