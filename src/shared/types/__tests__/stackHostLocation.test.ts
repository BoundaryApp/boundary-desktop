import { describe, expect, it } from 'vitest';
import { listenerLabel, parseStackHostLocation, sshLocationLabel } from '../stackHostLocation';

const ssh = {
  kind: 'ssh',
  host: ' pc.example.com ',
  user: 'ana',
  key: { kind: 'file', path: '~/.ssh/id_ed25519' },
  stackFolder: '/srv/stack',
};

describe('parseStackHostLocation', () => {
  it('reads nothing stored as this computer', () => {
    expect(parseStackHostLocation(undefined)).toEqual({ location: { kind: 'local' } });
    expect(parseStackHostLocation({ kind: 'local' })).toEqual({ location: { kind: 'local' } });
  });

  it('reads an SSH location, trimming its names', () => {
    expect(parseStackHostLocation({ ...ssh, port: 2222, hostKeyFingerprint: 'SHA256:abc' })).toEqual({
      location: { ...ssh, host: 'pc.example.com', port: 2222, hostKeyFingerprint: 'SHA256:abc' },
    });
    expect(parseStackHostLocation({ ...ssh, key: { kind: 'agent' } })).toEqual({
      location: { ...ssh, host: 'pc.example.com', key: { kind: 'agent' } },
    });
  });

  it.each([
    ['a string', 'ssh://pc'],
    ['an unknown kind', { kind: 'vm' }],
    ['no user', { ...ssh, user: '' }],
    ['a bad port', { ...ssh, port: 70000 }],
    ['no key', { ...ssh, key: { kind: 'keychain' } }],
    ['a relative stack folder', { ...ssh, stackFolder: 'stack' }],
    ['a fingerprint in another form', { ...ssh, hostKeyFingerprint: 'MD5:aa' }],
  ])('refuses %s rather than reading it as this computer', (_name, value) => {
    expect(parseStackHostLocation(value)).toHaveProperty('error');
  });
});

describe('sshLocationLabel', () => {
  it('names the port only when it isn’t 22', () => {
    expect(sshLocationLabel({ user: 'ana', host: 'pc', port: 22 })).toBe('ana@pc');
    expect(sshLocationLabel({ user: 'ana', host: 'pc', port: 2222 })).toBe('ana@pc:2222');
  });
});

const KEY = '3F9AC21E' + 'ab'.repeat(28);

describe('listener via', () => {
  it('parses a listener via and lowercases its key', () => {
    expect(parseStackHostLocation({ ...ssh, via: { kind: 'listener', listenerKey: ` ${KEY} ` } })).toEqual({
      location: { ...ssh, host: 'pc.example.com', via: { kind: 'listener', listenerKey: KEY.toLowerCase() } },
    });
  });

  it.each([
    ['63 characters', { kind: 'listener', listenerKey: KEY.slice(0, 63) }],
    ['non-hex', { kind: 'listener', listenerKey: 'g' + KEY.slice(1) }],
    ['another kind', { kind: 'relay', listenerKey: KEY }],
    ['not a record', 'listener'],
  ])('refuses a listener key of %s', (_name, via) => {
    expect(parseStackHostLocation({ ...ssh, via })).toEqual({
      error: "The stored stack location's listener key isn't 64 hex characters.",
    });
  });

  it('drops the port when via is set', () => {
    const result = parseStackHostLocation({ ...ssh, port: 2222, via: { kind: 'listener', listenerKey: KEY } });
    expect(result).toHaveProperty('location');
    expect((result as { location: object }).location).not.toHaveProperty('port');
  });

  it('labels a listener location without a port', () => {
    const via = { kind: 'listener' as const, listenerKey: KEY.toLowerCase() };
    expect(listenerLabel(via.listenerKey)).toBe('listener 3f9ac21e');
    expect(sshLocationLabel({ user: 'keith', host: listenerLabel(via.listenerKey), port: 2222, via })).toBe('keith@listener 3f9ac21e');
  });
});
