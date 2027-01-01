import { describe, expect, it } from 'vitest';
import { giveBackMiB, wholeGB } from '../engineGiveBack';

describe('giveBackMiB', () => {
  it('counts what LightRAG held on a 16 GB Mac once it is off', () => {
    expect(giveBackMiB(8192, 16384, {})).toBe(3072);
    expect(giveBackMiB(8192, 16384, { lightrag: 3072 })).toBe(0);
  });

  it('starts at exactly 2 GiB', () => {
    expect(giveBackMiB(5120 + 2048, 16384, {})).toBe(2048);
    expect(giveBackMiB(5120 + 2047, 16384, {})).toBe(0);
  });

  it('measures against the size the Mac can spare', () => {
    // Everything on wants more than 12 GB, which is all a 16 GB Mac gives.
    expect(giveBackMiB(12288, 16384, { everything: 20000 })).toBe(0);
    // An 8 GB Mac's engine is 4 GB whatever is on.
    expect(giveBackMiB(4096, 8192, {})).toBe(0);
  });

  it('is 0 for an engine smaller than it should be', () => {
    expect(giveBackMiB(4096, 16384, { lightrag: 3072 })).toBe(0);
  });
});

it('writes whole gigabytes without a decimal', () => {
  expect(wholeGB(3072)).toBe('3 GB');
  expect(wholeGB(2560)).toBe('2.5 GB');
});
