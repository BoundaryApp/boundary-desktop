import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenCodeEventStream, SseFrames, STREAM_SILENT_MS, type OpenCodeFollower } from '../openCodeEvents';
import { openCodeFake, settle } from './openCodeFake';

const log = vi.hoisted(() => vi.fn());
vi.mock('../../../../persistDebugLog', () => ({ persistDebugLog: log }));

function follower(...ids: string[]) {
  return {
    sessionIds: () => ids,
    onConnected: vi.fn(),
    onEvent: vi.fn(),
    onUnavailable: vi.fn(),
  } satisfies OpenCodeFollower;
}

describe('SseFrames', () => {
  it('joins frames split at any point and ignores comments', () => {
    const all = 'data: {"a":1}\n\n: heartbeat\n\ndata: {"b":2}\n\n';
    for (let cut = 0; cut <= all.length; cut += 1) {
      const frames = new SseFrames();
      expect([...frames.push(all.slice(0, cut)), ...frames.push(all.slice(cut))]).toEqual(['{"a":1}', '{"b":2}']);
    }
  });

  it('skips a frame past the limit and reads on', () => {
    const frames = new SseFrames(20);
    expect(frames.push(`data: ${'x'.repeat(40)}`)).toEqual([]);
    expect(frames.push('xxx\n')).toEqual([]);
    expect(frames.push('\ndata: next\n\n')).toEqual(['next']);
  });
});

describe('OpenCodeEventStream', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    log.mockClear();
  });
  afterEach(() => vi.useRealTimers());

  it('opens with the first follower, shares the stream and closes with the last', async () => {
    const fake = openCodeFake();
    const stream = new OpenCodeEventStream(fake.client);
    const a = follower('ses_a');
    const leaveA = stream.follow(a);
    await settle();
    fake.connect();
    await settle();
    expect(a.onConnected).toHaveBeenCalledTimes(1);
    const b = follower('ses_b');
    const leaveB = stream.follow(b);
    expect(b.onConnected).toHaveBeenCalledTimes(1);
    expect(fake.dials).toHaveLength(1);
    expect(fake.dials[0]).toContain('/api/event?types=session.created&types=');

    fake.emit('session.step.started', { sessionID: 'ses_b' });
    await settle();
    expect(a.onEvent).not.toHaveBeenCalled();
    expect(b.onEvent).toHaveBeenCalledWith({ type: 'session.step.started', data: { sessionID: 'ses_b' } });

    leaveA();
    expect(fake.closed).toBe(0);
    leaveB();
    await settle();
    expect(fake.closed).toBe(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fake.dials).toHaveLength(1);
  });

  it('drops events for other sessions without parsing them', async () => {
    const fake = openCodeFake();
    const stream = new OpenCodeEventStream(fake.client);
    stream.follow(follower('ses_a'));
    await settle();
    fake.connect();
    await settle();
    const parse = vi.spyOn(JSON, 'parse');
    fake.emit('session.text.delta', { sessionID: 'ses_other', delta: 'private' });
    await settle();
    expect(parse).not.toHaveBeenCalled();
    parse.mockRestore();
  });

  it('redials with growing waits and starts over once connected', async () => {
    const fake = openCodeFake();
    fake.refuse = new TypeError('fetch failed');
    const stream = new OpenCodeEventStream(fake.client);
    const a = follower('ses_a');
    const leave = stream.follow(a);
    await settle();
    for (const [wait, dials] of [[1_000, 2], [2_000, 3], [4_000, 4], [8_000, 5], [16_000, 6], [30_000, 7], [30_000, 8]]) {
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(fake.dials).toHaveLength(dials - 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fake.dials).toHaveLength(dials);
    }
    fake.refuse = null;
    await vi.advanceTimersByTimeAsync(30_000);
    fake.connect();
    await settle();
    fake.streams.at(-1)!.close();
    await settle();
    await vi.advanceTimersByTimeAsync(1_000);
    fake.connect();
    await settle();
    expect(a.onConnected).toHaveBeenCalledTimes(2);
    leave();
  });

  it('redials a silent stream, and a heartbeat keeps one open', async () => {
    const fake = openCodeFake();
    const stream = new OpenCodeEventStream(fake.client);
    const leave = stream.follow(follower('ses_a'));
    await settle();
    fake.connect();
    await settle();
    await vi.advanceTimersByTimeAsync(STREAM_SILENT_MS - 1);
    fake.write(': heartbeat\n\n');
    await settle();
    await vi.advanceTimersByTimeAsync(STREAM_SILENT_MS - 1);
    expect(fake.closed).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.closed).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fake.dials).toHaveLength(2);
    leave();
  });

  it.each([
    ['an unknown event type', () => new Response('{}', { status: 400 })],
    ['a page instead of a stream (OpenCode 1.x)', () => new Response('<html>', { headers: { 'content-type': 'text/html' } })],
  ])('gives up on %s', async (_name, answer) => {
    const fake = openCodeFake();
    fake.refuse = answer();
    const stream = new OpenCodeEventStream(fake.client);
    const a = follower('ses_a');
    stream.follow(a);
    await settle();
    expect(a.onUnavailable).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fake.dials).toHaveLength(1);
  });
});
