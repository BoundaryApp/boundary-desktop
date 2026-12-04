import { describe, expect, it, vi } from 'vitest';
import { probeActualSignIn, signInProbeUrl } from '../actualSignInMethod';

// Replies shaped like actualbudget/actual v26.11.0's `GET /account/needs-bootstrap`.
const reply = (data: unknown, ok = true) => vi.fn(async () => ({ ok, json: async () => data }));

describe('signInProbeUrl', () => {
  it('adds the account path to the address, keeping a proxy prefix', () => {
    expect(signInProbeUrl('https://budget.example.com')).toBe('https://budget.example.com/account/needs-bootstrap');
    expect(signInProbeUrl('https://example.com/actual/')).toBe('https://example.com/actual/account/needs-bootstrap');
    expect(signInProbeUrl(' http://10.0.0.5:5006 ')).toBe('http://10.0.0.5:5006/account/needs-bootstrap');
  });

  it('refuses anything that is not an http(s) address', () => {
    expect(signInProbeUrl('budget.example.com')).toBeNull();
    expect(signInProbeUrl('file:///etc/passwd')).toBeNull();
    expect(signInProbeUrl('')).toBeNull();
  });
});

describe('probeActualSignIn', () => {
  it('reads a password server', async () => {
    const fetchImpl = reply({ status: 'ok', data: { bootstrapped: true, loginMethod: 'password', multiuser: false } });
    await expect(probeActualSignIn('https://b.example.com', fetchImpl)).resolves.toEqual({ method: 'password', setUp: true });
    expect(fetchImpl).toHaveBeenCalledWith('https://b.example.com/account/needs-bootstrap', expect.objectContaining({ redirect: 'error' }));
  });

  it('reads an OpenID server and a header-auth server', async () => {
    await expect(
      probeActualSignIn('https://b.example.com', reply({ status: 'ok', data: { bootstrapped: true, loginMethod: 'openid', multiuser: true } }))
    ).resolves.toEqual({ method: 'openid', setUp: true });
    await expect(
      probeActualSignIn('https://b.example.com', reply({ status: 'ok', data: { bootstrapped: true, loginMethod: 'header' } }))
    ).resolves.toEqual({ method: 'header', setUp: true });
  });

  it('says when nobody has set the server up yet', async () => {
    await expect(
      probeActualSignIn('https://b.example.com', reply({ status: 'ok', data: { bootstrapped: false, loginMethod: 'password' } }))
    ).resolves.toEqual({ method: 'password', setUp: false });
  });

  it('is unknown for a failed request, an error status, a reply that is not Actual, or a bad address', async () => {
    const unknown = { method: 'unknown' };
    await expect(probeActualSignIn('https://b.example.com', vi.fn(async () => Promise.reject(new Error('ECONNREFUSED'))))).resolves.toEqual(unknown);
    await expect(probeActualSignIn('https://b.example.com', reply({}, false))).resolves.toEqual(unknown);
    await expect(probeActualSignIn('https://b.example.com', reply('<html>'))).resolves.toEqual(unknown);
    await expect(probeActualSignIn('https://b.example.com', reply({ status: 'ok', data: { loginMethod: 'ldap' } }))).resolves.toEqual(unknown);
    await expect(
      probeActualSignIn('https://b.example.com', vi.fn(async () => ({ ok: true, json: async () => Promise.reject(new SyntaxError('bad json')) })))
    ).resolves.toEqual(unknown);
    const never = vi.fn();
    await expect(probeActualSignIn('not a url', never)).resolves.toEqual(unknown);
    expect(never).not.toHaveBeenCalled();
  });

  it('gives up after the timeout', async () => {
    const hang = vi.fn(
      (_url: string, init: { signal: AbortSignal }) =>
        new Promise<never>((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)))
    );
    await expect(probeActualSignIn('https://b.example.com', hang, 1)).resolves.toEqual({ method: 'unknown' });
  });
});
