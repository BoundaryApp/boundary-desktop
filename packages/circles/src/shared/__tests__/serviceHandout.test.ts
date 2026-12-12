import { describe, expect, it } from 'vitest';
import { handoutUrl, parseServiceKeys, parseServiceKeysAck, parseServiceKeysWithdrawn } from '../serviceHandout';

const keys = {
  service: 'twenty.acme',
  level: 'write',
  url: 'https://crm.example.com/mcp',
  read: { id: 'k1', token: 'ro' },
  write: { id: 'k2', token: 'rw' },
};

describe('handoutUrl', () => {
  it('takes a public https URL as its MCP endpoint without a query', () => {
    expect(handoutUrl('https://crm.example.com/mcp?mode=meta')).toBe('https://crm.example.com/mcp');
    expect(handoutUrl('https://crm.example.com/')).toBe('https://crm.example.com/mcp');
    expect(handoutUrl('https://crm.example.com:8443/acme/mcp/')).toBe('https://crm.example.com:8443/acme/mcp');
  });

  it('refuses anything that would point a member’s agent at their own machine or network', () => {
    for (const url of [
      'http://crm.example.com/mcp',
      'https://localhost/mcp',
      'https://host.docker.internal/mcp',
      'https://printer.local/mcp',
      'https://127.0.0.1/mcp',
      'https://10.0.0.5/mcp',
      'https://[::1]/mcp',
      'https://intranet/mcp',
      'https://user:pass@crm.example.com/mcp',
      'not a url',
      42,
    ]) {
      expect(handoutUrl(url)).toBeNull();
    }
  });
});

describe('parseServiceKeys', () => {
  it('takes a write hand-out with both keys, and a read one with the read key only', () => {
    expect(parseServiceKeys(keys)).toEqual(keys);
    const { write: _write, ...read } = keys;
    expect(parseServiceKeys({ ...read, level: 'read', write: keys.write })).toEqual({ ...read, level: 'read' });
  });

  it('refuses this Mac’s Twenty, a write hand-out without its key, and malformed keys', () => {
    expect(parseServiceKeys({ ...keys, service: 'twenty.main' })).toBeNull();
    expect(parseServiceKeys({ ...keys, service: 'other.acme' })).toBeNull();
    expect(parseServiceKeys({ ...keys, write: undefined })).toBeNull();
    expect(parseServiceKeys({ ...keys, read: { id: 'k1', token: 'has space' } })).toBeNull();
    expect(parseServiceKeys({ ...keys, url: 'https://localhost/mcp' })).toBeNull();
    expect(parseServiceKeys(null)).toBeNull();
  });
});

describe('answers and withdrawals', () => {
  it('reads an answer for keys or for a withdrawal', () => {
    expect(parseServiceKeysAck({ service: 'twenty.acme', read: 'k1' })).toEqual({ service: 'twenty.acme', read: 'k1' });
    expect(parseServiceKeysAck({ service: 'twenty.acme', withdrawn: true, read: 'k1' })).toEqual({ service: 'twenty.acme', withdrawn: true });
    expect(parseServiceKeysAck({ service: 'twenty.acme' })).toBeNull();
    expect(parseServiceKeysWithdrawn({ service: 'twenty.acme' })).toEqual({ service: 'twenty.acme' });
    expect(parseServiceKeysWithdrawn({ service: 'twenty.main' })).toBeNull();
  });
});
