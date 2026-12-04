import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ringSamples, setRingSound } from '../ringSound';

describe('ringSamples', () => {
  const rate = 8_000;
  const samples = ringSamples(rate);
  const loudest = (from: number, to: number) => Math.max(...Array.from(samples.subarray(Math.round(from * rate), Math.round(to * rate)), Math.abs));

  it('is three seconds: two chimes, then quiet until the loop starts again', () => {
    expect(samples.length).toBe(3 * rate);
    expect(loudest(0, 0.45)).toBeGreaterThan(0.05);
    expect(loudest(0.55, 1)).toBeGreaterThan(0.05);
    expect(loudest(1.01, 3)).toBe(0);
  });

  it('starts and ends silent, so the loop does not click', () => {
    expect(samples[0]).toBe(0);
    expect(samples[samples.length - 1]).toBe(0);
  });

  it('stays well inside full scale', () => {
    expect(loudest(0, 3)).toBeLessThan(0.5);
  });
});

describe('setRingSound', () => {
  class FakeContext {
    static made: FakeContext[] = [];
    state: AudioContextState = 'suspended';
    onstatechange: (() => void) | null = null;
    destination = {};
    closed = false;
    constructor() {
      FakeContext.made.push(this);
    }
    createBuffer = () => ({ copyToChannel: (): void => undefined });
    createBufferSource = () => ({ connect: (): void => undefined, start: (): void => undefined, stop: (): void => undefined });
    close = () => {
      this.closed = true;
      return Promise.resolve();
    };
    become(state: AudioContextState) {
      this.state = state;
      this.onstatechange?.();
    }
  }

  const win = window as unknown as { AudioContext?: unknown };
  const real = win.AudioContext;
  beforeEach(() => {
    FakeContext.made = [];
    win.AudioContext = FakeContext;
  });
  afterEach(() => {
    setRingSound(false);
    win.AudioContext = real;
  });

  it('reports the audio state when the ring starts and when it changes, and nothing after it stops', () => {
    const report = vi.fn();
    setRingSound(true, report);
    setRingSound(true, report);
    expect(FakeContext.made).toHaveLength(1);
    FakeContext.made[0].become('running');
    setRingSound(false);
    FakeContext.made[0].become('closed');
    expect(report.mock.calls).toEqual([['suspended'], ['running']]);
    expect(FakeContext.made[0].closed).toBe(true);
  });

  it('reports why the ring could not start', () => {
    const report = vi.fn();
    win.AudioContext = undefined;
    setRingSound(true, report);
    setRingSound(false);
    win.AudioContext = class {
      constructor() {
        throw new Error('no device');
      }
    };
    setRingSound(true, report);
    expect(report.mock.calls).toEqual([['unavailable'], ['error']]);
  });
});
