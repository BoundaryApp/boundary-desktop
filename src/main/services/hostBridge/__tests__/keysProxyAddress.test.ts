import { describe, expect, it } from 'vitest';
import { isDeniedAddress } from '../keysProxyAddress';

describe('isDeniedAddress', () => {
  it.each([
    '10.1.2.3',
    '172.20.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '127.0.0.1',
    '0.0.0.0',
    '100.64.0.1',
    '198.18.0.5',
    '192.0.0.8',
    '192.0.2.1',
    '192.88.99.1',
    '198.51.100.7',
    '203.0.113.9',
    '224.0.0.251',
    '239.255.255.250',
    '240.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    '::a00:1',
    'fe80::1',
    'fe80::1%en0',
    'fec0::1',
    'fd00::1',
    'ff02::fb',
    '100::1',
    '100:0:0:1::1',
    '2001::1',
    '2001:2::1',
    '2001:db8::1',
    '3fff::1',
    '5f00::1',
    '64:ff9b:1::a00:1',
    '::ffff:169.254.169.254',
    '::ffff:10.0.0.1',
    '::ffff:a00:1',
    '::ffff:8.8.8.8',
    '::ffff:0:a00:1',
    'not an address',
  ])('denies %s', (address) => {
    expect(isDeniedAddress(address)).toBe(true);
  });

  it.each([
    '64:ff9b::10.0.0.1',
    '64:ff9b::a9fe:a9fe',
    '64:ff9b::7f00:1',
    '64:ff9b::c0a8:101',
    '2002:c0a8:101::1',
    '2002:a00:1::',
    '2002:7f00:1::1',
  ])('denies %s, whose embedded IPv4 address is denied', (address) => {
    expect(isDeniedAddress(address)).toBe(true);
  });

  it.each(['93.184.216.34', '2606:2800:220:1::1', '8.8.8.8', '64:ff9b::808:808', '64:ff9b::93.184.216.34', '2002:808:808::1'])(
    'allows %s',
    (address) => {
      expect(isDeniedAddress(address)).toBe(false);
    }
  );
});
