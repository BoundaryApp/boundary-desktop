import { describe, expect, it } from 'vitest';
import { hostFromHelp, parseKeyHost, validKeyName, validPlacementName } from '../integrationKeyHost';

describe('validKeyName', () => {
  it.each(['EXAMPLE_API_KEY', '_KEY', 'A', `A${'B'.repeat(63)}`])('accepts %j', (name) => {
    expect(validKeyName(name)).toBe(true);
  });

  it.each(['', 'lower', 'MY-KEY', '1KEY', 'A B', `A${'B'.repeat(64)}`])('refuses %j', (name) => {
    expect(validKeyName(name)).toBe(false);
  });
});

describe('parseKeyHost', () => {
  it('lower-cases and trims a host name', () => {
    expect(parseKeyHost('API.Example.com')).toBe('api.example.com');
    expect(parseKeyHost(' api.example.com\n')).toBe('api.example.com');
  });

  it.each([
    'https://api.example.com',
    'api.example.com:8443',
    'api.example.com/v1',
    'localhost',
    '1.2.3.4',
    '[::1]',
    '::1',
    'printer.local',
    'host.docker.internal',
    'app.localhost',
    'site.test',
    'router.home.arpa',
    'example',
    '',
    'bad_host.example.com',
    '-x.example.com',
  ])('refuses %j', (input) => {
    expect(parseKeyHost(input)).toBeNull();
  });
});

describe('hostFromHelp', () => {
  it('takes the host of an https URL', () => {
    expect(hostFromHelp('https://dashboard.example.com/keys')).toBe('dashboard.example.com');
  });

  it('ignores http URLs, prose and nothing', () => {
    expect(hostFromHelp('http://x.example.com')).toBeNull();
    expect(hostFromHelp('Get one from your account page')).toBeNull();
    expect(hostFromHelp(undefined)).toBeNull();
  });

  it('ignores an https URL whose host the key rule refuses', () => {
    expect(hostFromHelp('https://localhost/keys')).toBeNull();
  });
});

describe('validPlacementName', () => {
  it.each([
    ['X-Api-Key', true],
    ['api_key', true],
    ['Authorization', true],
    ['bad name', false],
    ['Host', false],
    ['Cookie', false],
    ['content-length', false],
    ['Transfer-Encoding', false],
    ['CONNECTION', false],
    ['', false],
    ['a'.repeat(65), false],
  ])('%j → %s', (name, ok) => {
    expect(validPlacementName(name)).toBe(ok);
  });
});
