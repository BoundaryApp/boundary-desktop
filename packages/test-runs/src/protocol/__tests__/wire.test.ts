import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CardAsk } from '../../core';
import { createMemoryNetwork, fixtureConductor, fixtureTester } from '../../__tests__/fixtureHost';
import { PeerCaller } from '../../conductor/peerCaller';
import { readToConductor, readToTester, splitReply, type ToConductor, type ToTester } from '../messages';

const BYTES = 4096;

/**
 * Golden wire messages: what a conductor sends and what a tester answers, encoded by the code as it
 * was before test runs moved into a package, for testers without part cards, with them, and with no
 * version known. Installed builds speak this format, so a change to an existing message is a wire
 * change. Regenerate only on purpose: WRITE_WIRE_FIXTURE=1.
 */
const FIXTURE = join(import.meta.dirname, 'fixtures', 'wire.json');
const RUN = '0123456789abcdef';

const READY: CardAsk = {
  kind: 'ready',
  step: 'look',
  where: 'Chats',
  watch: 'the new message',
  title: 'Check the thread',
  do: ['Open Chats', 'Find the thread'],
  questions: [{ step: 'saw', ask: 'Did it show?', answers: ['Yes', 'No', 'I didn’t see it', 'Not sure'] }],
};
const BIG_READY: CardAsk = {
  ...READY,
  do: Array.from({ length: 12 }, (_, i) => `Step ${i} ${'é'.repeat(30)}`),
  questions: Array.from({ length: 6 }, (_, i) => ({ step: `q${i}`, ask: `Question ${i} ${'ö'.repeat(400)}`, answers: ['Yes', 'No'] })),
};
const HUGE_READY: CardAsk = { ...BIG_READY, do: Array.from({ length: 12 }, (_, i) => `Step ${i} ${'é'.repeat(300)}`) };
const QUESTION: CardAsk = { kind: 'question', step: 'saw', ask: 'Did it show?', answers: ['Yes', 'No'], after: 'look', do: ['Look'] };
const APPROVAL: CardAsk = { kind: 'approval', step: 'join', action: 'circle.join', args: { code: 'abc' }, why: 'Joins a test Circle' };

async function conductorMessages(partCards: boolean | undefined): Promise<ToTester[]> {
  const sent: ToTester[] = [];
  let n = 0;
  const caller = new PeerCaller({
    ...(partCards !== undefined ? { partCards } : {}),
    to: { channel: 'a'.repeat(64), peer: 'tester' },
    run: RUN,
    name: 'Sam',
    transport: {
      maxPayloadBytes: BYTES,
      send: (_to, p) => {
        sent.push(structuredClone(p) as ToTester);
        return true;
      },
      subscribe: (): (() => void) => () => undefined,
      isOnline: () => true,
    },
    clock: { setTimeout, clearTimeout, setInterval, clearInterval },
    newId: () => (++n).toString(16).padStart(16, '0'),
  });
  void caller.start({ pkg: { id: 'pkg', hash: 'h'.repeat(64) }, role: 'member', title: 'Package', asks: 2, minutes: 5, from: 'Dev' });
  const ex = caller.executor();
  void ex.act('circle.join', { code: 'abc' }, 30_000);
  void ex.query('circle.members', { circle: 'c' });
  void ex.observe(7);
  for (const card of [READY, BIG_READY, HUGE_READY, QUESTION, APPROVAL]) void ex.ask(card).catch((): null => null);
  void caller.request('ping', {}, 1_000);
  void caller.request('end', {}, 1_000);
  caller.close();
  await vi.advanceTimersByTimeAsync(0);
  return sent;
}

/** What a conductor sends a tester when the app quits mid-step. */
async function stopMessages(): Promise<ToTester[]> {
  const net = createMemoryNetwork('room');
  const lead = net.transportFor('lead');
  const sent: ToTester[] = [];
  const recording = { ...lead, send: (to: Parameters<typeof lead.send>[0], p: unknown) => (sent.push(structuredClone(p) as ToTester), lead.send(to, p)) };
  const { conductor } = fixtureConductor(recording);
  fixtureTester(net.transportFor('peer'), { act: () => new Promise(() => undefined) });
  await conductor.start({ packageId: 'echo', channel: 'room', assignments: { peer: 'peer' } });
  for (let i = 0; i < 20 && !sent.some((m) => m.t === 'call' && m.op === 'call'); i++) await vi.advanceTimersByTimeAsync(100);
  void conductor.stopForQuit(1_000);
  await vi.advanceTimersByTimeAsync(0);
  return sent.filter((m) => m.t === 'stop');
}

const reply = (id: string, text: string): ToConductor[] => {
  const parts = splitReply(text, BYTES);
  return parts.map((chunk, part) => ({ t: 'reply', run: RUN, id, part, of: parts.length, chunk }));
};

async function wire(): Promise<Record<string, unknown>> {
  const longReply = JSON.stringify({ ok: true, data: { lines: Array.from({ length: 80 }, (_, i) => `line ${i} "quoted" ✓ ${'ü'.repeat(40)} 😀`) } });
  return {
    toTesterNoPartCards: await conductorMessages(false),
    toTesterPartCards: await conductorMessages(true),
    toTesterNoVersion: await conductorMessages(undefined),
    toTesterStop: await stopMessages(),
    toConductor: [
      { t: 'started', run: RUN, ok: true },
      { t: 'started', run: RUN, ok: false, reason: 'declined' },
      { t: 'stopped', run: RUN, by: 'silence' },
      { t: 'correct', run: RUN, step: 'saw', answer: 'No' },
      ...reply('0000000000000001', JSON.stringify({ ok: true, data: { identity: 'x' } })),
      ...reply('0000000000000002', longReply),
      ...reply('0000000000000003', JSON.stringify({ ok: false, error: 'Nope', code: 'not-found' })),
    ],
  };
}

describe('wire format', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('matches the golden messages byte for byte', async () => {
    const now = JSON.stringify(await wire(), null, 1);
    if (process.env.WRITE_WIRE_FIXTURE === '1') writeFileSync(FIXTURE, `${now}\n`);
    expect(now).toBe(readFileSync(FIXTURE, 'utf8').trimEnd());
  });

  it('every golden message passes its reader', () => {
    const golden = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Record<string, unknown[]>;
    for (const key of ['toTesterNoPartCards', 'toTesterPartCards', 'toTesterNoVersion', 'toTesterStop']) {
      for (const m of golden[key]) expect(readToTester(m), JSON.stringify(m)).not.toBeNull();
    }
    for (const m of golden.toConductor) expect(readToConductor(m), JSON.stringify(m)).not.toBeNull();
  });
});
