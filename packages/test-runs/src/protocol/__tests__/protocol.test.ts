import { describe, expect, it } from 'vitest';
import type { CardAsk } from '@boundaryapp/test-runs/core';
import {
  REPLY_CHUNK_CHARS,
  cardForTester,
  ReplyAssembler,
  fitsSignal,
  readToConductor,
  readToTester,
  resultSchema,
  routeMessage,
  unreadableShape,
  splitReply,
  type ToConductor,
  type ToTester,
} from '../messages';
import { cardCallBytes } from '../messages';

const BYTES = 4096;
const CALL_BYTES = cardCallBytes(BYTES);

const RUN = '0123456789abcdef';
const ID = 'fedcba9876543210';
type Reply = ToConductor & { t: 'reply' };

const toTester: ToTester[] = [
  { t: 'start', run: RUN, pkg: { id: 'p', hash: 'abc' }, role: 'tester', title: 'T', asks: 2, minutes: 5, from: 'Dev' },
  { t: 'call', run: RUN, id: ID, op: 'call', name: 'make', args: { a: 1 } },
  { t: 'call', run: RUN, id: ID, op: 'observe', since: 3 },
  { t: 'call', run: RUN, id: ID, op: 'ping' },
  { t: 'call', run: RUN, id: ID, op: 'ask', card: { kind: 'approval', step: 's', action: 'a', args: { x: 'y' }, why: 'w' } },
  { t: 'call', run: RUN, id: ID, op: 'ask', card: { kind: 'question', step: 's', ask: 'ok?', answers: ['yes', 'no'] } },
  { t: 'call', run: RUN, id: ID, op: 'ask', card: { kind: 'ready', step: 'r', where: 'Open a chat', watch: 'The first reply' } },
  {
    t: 'call',
    run: RUN,
    id: ID,
    op: 'ask',
    card: { kind: 'question', step: 's', ask: 'ok?', answers: ['yes', 'no'], means: { yes: 'It worked', no: 'It broke' } },
  },
  { t: 'stop', run: RUN },
];
const toConductor: ToConductor[] = [
  { t: 'started', run: RUN, ok: true },
  { t: 'started', run: RUN, ok: false, reason: 'busy' },
  { t: 'reply', run: RUN, id: ID, part: 0, of: 1, chunk: '{}' },
  { t: 'stopped', run: RUN, by: 'silence' },
  { t: 'correct', run: RUN, step: 'no-jump', answer: 'Yes' },
];

describe('protocol readers', () => {

  it('round-trips every message', () => {
    for (const m of toTester) expect(readToTester(JSON.parse(JSON.stringify(m)))).toEqual(m);
    for (const m of toConductor) expect(readToConductor(JSON.parse(JSON.stringify(m)))).toEqual(m);
  });

  it('a call with a ready card parses', () => {
    const msg = { t: 'call', run: RUN, id: ID, op: 'ask', card: { kind: 'ready', step: 'r', where: 'w', watch: 'x' } };
    expect(readToTester(msg)).toEqual(msg);
    expect(readToTester({ ...msg, card: { kind: 'ready', step: 'r', where: 'w' } })).toBeNull();
  });

  it('a question card with means parses', () => {
    const card = { kind: 'question', step: 's', ask: 'q', answers: ['a'], means: { a: 'meaning' } };
    const msg = { t: 'call', run: RUN, id: ID, op: 'ask', card };
    expect(readToTester(msg)).toEqual(msg);
    expect(readToTester({ ...msg, card: { ...card, means: { a: 1 } } })).toBeNull();
  });

  it('rejects unknown t, extra keys and bad ids', () => {
    expect(readToTester({ t: 'nope', run: RUN })).toBeNull();
    expect(readToTester({ t: 'stop', run: RUN, extra: 1 })).toBeNull();
    expect(readToTester({ t: 'stop', run: 'ZZZZ' })).toBeNull();
    expect(readToTester({ t: 'stop', run: RUN.toUpperCase() })).toBeNull();
    expect(readToTester('x')).toBeNull();
    expect(readToTester(null)).toBeNull();
    expect(readToConductor({ t: 'stopped', run: RUN, by: 'other' })).toBeNull();
    expect(readToConductor({ t: 'started', run: RUN, ok: false })).toBeNull();
    expect(readToConductor({ t: 'reply', run: RUN, id: 'short', part: 0, of: 1, chunk: '' })).toBeNull();
  });

  it('a correction names a step and an answer', () => {
    const msg = { t: 'correct', run: RUN, step: 'no-jump', answer: 'Yes' };
    expect(readToConductor(msg)).toEqual(msg);
    expect(readToConductor({ ...msg, step: '' })).toBeNull();
    expect(readToConductor({ ...msg, answer: 1 })).toBeNull();
    expect(readToConductor({ ...msg, note: 'n' })).toBeNull();
    expect(readToConductor({ ...msg, answer: 'x'.repeat(201) })).toBeNull();
  });

  it('rejects out-of-range numbers', () => {
    const r = { t: 'reply', run: RUN, id: ID, chunk: '' };
    expect(readToConductor({ ...r, part: 1, of: 1 })).toBeNull();
    expect(readToConductor({ ...r, part: -1, of: 1 })).toBeNull();
    expect(readToConductor({ ...r, part: 0, of: 0 })).toBeNull();
    expect(readToConductor({ ...r, part: 0.5, of: 2 })).toBeNull();
    const s = toTester[0] as Record<string, unknown>;
    expect(readToTester({ ...s, minutes: -1 })).toBeNull();
    expect(readToTester({ ...s, asks: 1.5 })).toBeNull();
  });
});

describe('splitReply and ReplyAssembler', () => {
  const reply = (id: string, part: number, of: number, chunk: string): Reply => ({ t: 'reply', run: RUN, id, part, of, chunk });

  it('splits 9,500 characters into 4 parts that reassemble', () => {
    const text = 'a'.repeat(9500);
    const parts = splitReply(text, BYTES);
    expect(parts).toHaveLength(4);
    expect(parts.every((p) => p.length <= REPLY_CHUNK_CHARS)).toBe(true);
    expect(parts.join('')).toBe(text);
  });

  it('returns one empty part for empty text', () => expect(splitReply('', BYTES)).toEqual(['']));

  it('does not split a surrogate pair at the boundary', () => {
    const text = 'a'.repeat(REPLY_CHUNK_CHARS - 1) + '😀' + 'b'.repeat(100);
    const parts = splitReply(text, BYTES);
    expect(parts.length).toBe(2);
    expect(parts.join('')).toBe(text);
    for (const p of parts) {
      expect(p.length).toBeLessThanOrEqual(REPLY_CHUNK_CHARS);
      expect(p).toBe(p.toWellFormed());
    }
  });

  it('assembles out of order and ignores duplicates', () => {
    const text = 'x'.repeat(7000);
    const parts = splitReply(text, BYTES);
    const asm = new ReplyAssembler();
    expect(asm.add(reply(ID, 2, 3, parts[2]!))).toBeNull();
    expect(asm.add(reply(ID, 2, 3, parts[2]!))).toBeNull();
    expect(asm.add(reply(ID, 0, 3, parts[0]!))).toBeNull();
    expect(asm.add(reply(ID, 1, 3, parts[1]!))).toBe(text);
  });

  it('ignores parts out of range or with a different of', () => {
    const asm = new ReplyAssembler();
    expect(asm.add(reply(ID, 0, 2, 'a'))).toBeNull();
    expect(asm.add(reply(ID, 5, 2, 'z'))).toBeNull();
    expect(asm.add(reply(ID, 1, 3, 'z'))).toBeNull();
    expect(asm.add(reply(ID, 1, 2, 'b'))).toBe('ab');
  });

  it('drop forgets partial replies of a run', () => {
    const asm = new ReplyAssembler();
    asm.add(reply(ID, 0, 2, 'a'));
    asm.drop(RUN);
    expect(asm.add(reply(ID, 1, 2, 'b'))).toBeNull();
  });

  it('splits escaped and wide text so every message fits', () => {
    const texts = ['"'.repeat(9000), '\\'.repeat(9000), '\u4e2d'.repeat(9000), '\u0001'.repeat(5000), '\u{1F600}'.repeat(5000)];
    for (const text of texts) {
      const parts = splitReply(text, BYTES);
      expect(parts.join('')).toBe(text);
      for (const [n, chunk] of parts.entries()) {
        expect(chunk.length).toBeLessThanOrEqual(REPLY_CHUNK_CHARS);
        const bytes = Buffer.byteLength(JSON.stringify(reply(ID, n, 9999, chunk)));
        expect(bytes).toBeLessThan(4096);
      }
    }
  });

  it('keeps a 3,000-character one-byte part under 4,096 bytes', () => {
    const msg = reply(ID, 9999, 9999, 'a'.repeat(REPLY_CHUNK_CHARS));
    expect(Buffer.byteLength(JSON.stringify(msg))).toBeLessThan(4096);
  });

  it('measures: 3,000 raw quotes or backslashes break the limit, which is why parts are also capped by bytes', () => {
    for (const ch of ['"', '\\']) {
      const msg = reply(ID, 9999, 9999, ch.repeat(REPLY_CHUNK_CHARS));
      expect(Buffer.byteLength(JSON.stringify(msg))).toBeGreaterThan(4096);
    }
  });
});

describe('ReplyAssembler.forget', () => {
  it('discards the parts held for one id and leaves others', () => {
    const asm = new ReplyAssembler();
    const run = '0123456789abcdef';
    const part = (id: string, n: number) => ({ t: 'reply' as const, run, id, part: n, of: 2, chunk: `${n}` });
    asm.add(part('1111111111111111', 0));
    asm.add(part('2222222222222222', 0));
    asm.forget('1111111111111111');
    expect(asm.add(part('1111111111111111', 1))).toBeNull();
    expect(asm.add(part('2222222222222222', 1))).toBe('01');
  });
});

describe('result schema', () => {
  it('a failed result may carry a code', () => {
    const r = resultSchema.safeParse({ ok: false, error: 'x', code: 'last-admin' });
    expect(r.success && r.data).toEqual({ ok: false, error: 'x', code: 'last-admin' });
    expect(resultSchema.safeParse({ ok: false, error: 'x' }).success).toBe(true);
  });

  it.each(['Last-Admin', 'last_admin', 'last--admin', '-last', 'last-', 'admin2', '', 'last admin'])(
    'rejects a code that isn’t lowercase words with hyphens: %j',
    (code) => {
      expect(resultSchema.safeParse({ ok: false, error: 'x', code }).success).toBe(false);
    },
  );
});

describe('part fields and the tester gate', () => {
  const partCard: CardAsk = {
    kind: 'ready',
    step: 'r1',
    where: 'Chat',
    watch: 'The card',
    title: 'One question',
    do: ['Pick Green'],
    questions: [{ step: 'q1', ask: 'Saw it?', answers: ['Yes', 'No', 'I didn’t see it'] }],
  };
  const question: CardAsk = { kind: 'question', step: 'q1', ask: 'Saw it?', answers: ['Yes'], after: 'r1', do: ['Press Send'] };
  const call = (card: unknown) => ({ t: 'call', run: RUN, id: ID, op: 'ask', card });

  it('a call carrying a ready card with part fields parses', () => {
    expect(readToTester(call(partCard))).toEqual(call(partCard));
    expect(readToTester(call(question))).toEqual(call(question));
  });

  it('a ready card with a do item over 500 characters is refused', () => {
    expect(readToTester(call({ ...partCard, do: ['x'.repeat(501)] }))).toBeNull();
  });

  it('cardForTester strips part fields when the host says the tester can’t read them', () => {
    expect(cardForTester(partCard, false, CALL_BYTES)).toEqual({ kind: 'ready', step: 'r1', where: 'Chat', watch: 'The card' });
    expect(cardForTester(question, false, CALL_BYTES)).toEqual({ kind: 'question', step: 'q1', ask: 'Saw it?', answers: ['Yes'] });
  });

  it('cardForTester keeps them when the host says the tester reads them', () => {
    expect(cardForTester(partCard, true, CALL_BYTES)).toEqual(partCard);
    expect(cardForTester(question, true, CALL_BYTES)).toEqual(question);
  });

  it('cardForTester strips them for the false case of an unset version', () => {
    expect(cardForTester(partCard, false, CALL_BYTES)).toEqual({ kind: 'ready', step: 'r1', where: 'Chat', watch: 'The card' });
  });

  it('keeps Not sure among a question’s answers on every path, and a preview of ten offered answers parses', () => {
    const withNotSure: CardAsk = { ...question, answers: ['Yes', 'No', 'I didn’t see it', 'Not sure'] };
    for (const part of [false, true]) {
      expect(cardForTester(withNotSure, part, CALL_BYTES)).toMatchObject({ answers: ['Yes', 'No', 'I didn’t see it', 'Not sure'] });
    }
    expect(cardForTester({ ...withNotSure, do: ['x'.repeat(600)] }, true, CALL_BYTES)).toMatchObject({ answers: withNotSure.answers });
    const answers = [...Array.from({ length: 8 }, (_, i) => `Answer ${i}`), 'I didn’t see it', 'Not sure'];
    const ten: CardAsk = { ...partCard, questions: [{ step: 'q1', ask: 'Saw it?', answers }] };
    expect(cardForTester(ten, true, CALL_BYTES)).toEqual(ten);
  });

  it('cardForTester drops previews a tester would refuse, even under the byte cap', () => {
    const longAsk: CardAsk = { ...partCard, questions: [{ step: 'q1', ask: 'x'.repeat(600), answers: ['Yes'] }] };
    const out = cardForTester(longAsk, true, CALL_BYTES);
    expect(Object.hasOwn(out, 'questions')).toBe(false);
    expect(readToTester(call(out))).toEqual(call(out));

    const many: CardAsk = { ...partCard, questions: Array.from({ length: 21 }, (_, i) => ({ step: `q${i}`, ask: 'Ok?', answers: ['Yes'] })) };
    expect(readToTester(call(cardForTester(many, true, CALL_BYTES)))).not.toBeNull();
  });

  it('cardForTester drops a question’s do list a tester would refuse', () => {
    const out = cardForTester({ ...question, do: ['x'.repeat(600)] }, true, CALL_BYTES);
    expect(out).toEqual({ kind: 'question', step: 'q1', ask: 'Saw it?', answers: ['Yes'], after: 'r1' });
    expect(readToTester(call(out))).toEqual(call(out));
  });

  it('cardForTester measures a card without Node’s Buffer, so the renderer can use it', () => {
    const buffer = globalThis.Buffer;
    try {
      // The renderer has no Buffer.
      Reflect.deleteProperty(globalThis, 'Buffer');
      const many = Array.from({ length: 12 }, (_, i) => ({ step: `q${i}`, ask: 'A long question about the card. '.repeat(8), answers: ['Yes'] }));
      expect(Object.hasOwn(cardForTester({ ...partCard, questions: many }, true, CALL_BYTES), 'questions')).toBe(false);
    } finally {
      globalThis.Buffer = buffer;
    }
  });

  it('cardForTester drops questions, then do, when the call would pass 3,500 bytes', () => {
    const long = 'A long question about what the card showed. '.repeat(6);
    const big: CardAsk = {
      ...partCard,
      questions: Array.from({ length: 12 }, (_, i) => ({ step: `q${i}`, ask: long, answers: ['Yes', 'No', 'I didn’t see it'] })),
    };
    const out = cardForTester(big, true, CALL_BYTES);
    expect(out).toEqual({ ...partCard, questions: undefined, do: ['Pick Green'] } satisfies CardAsk);
    expect(Object.hasOwn(out, 'questions')).toBe(false);
    expect(readToTester(call(out))).toEqual(call(out));

    const huge: CardAsk = { ...big, do: Array.from({ length: 12 }, () => 'x'.repeat(400)) };
    const trimmed = cardForTester(huge, true, CALL_BYTES);
    expect(trimmed).toEqual({ kind: 'ready', step: 'r1', where: 'Chat', watch: 'The card', title: 'One question' });
  });
});

describe('a transport with a smaller payload limit', () => {
  const SMALL = 1024;

  it('a call over the limit does not fit', () => {
    const call: ToTester = { t: 'call', run: RUN, id: ID, op: 'call', name: 'make', args: { text: 'x'.repeat(2000) } };
    expect(fitsSignal(call, SMALL)).toBe(false);
    expect(fitsSignal(call, BYTES)).toBe(true);
  });

  it('splits a reply into parts that each fit the limit once wrapped', () => {
    const text = JSON.stringify({ ok: true, data: { lines: Array.from({ length: 60 }, (_, i) => `line ${i} "q" ✓ 😀 ${'ü'.repeat(20)}`) } });
    const parts = splitReply(text, SMALL);
    expect(parts.length).toBeGreaterThan(2);
    expect(parts.join('')).toBe(text);
    parts.forEach((chunk, part) => {
      const msg: ToConductor = { t: 'reply', run: RUN, id: ID, part, of: parts.length, chunk };
      expect(fitsSignal(msg, SMALL)).toBe(true);
    });
  });

  it('drops a ready card’s previews sooner on a smaller transport', () => {
    const card: CardAsk = {
      kind: 'ready',
      step: 'r',
      where: 'Chat',
      watch: 'Card',
      questions: [{ step: 'q', ask: 'x'.repeat(400), answers: ['Yes'] }],
    };
    expect(cardForTester(card, true, CALL_BYTES)).toEqual(card);
    expect(Object.hasOwn(cardForTester(card, true, cardCallBytes(SMALL)), 'questions')).toBe(false);
  });
});

describe('unreadable payloads', () => {
  it('names a card field an older tester refuses, with no values', () => {
    const call = { t: 'call', run: RUN, id: ID, op: 'ask', card: { kind: 'ready', step: 's', where: 'W', watch: 'secret words', badge: 'x' } };
    const shape = unreadableShape(call);
    expect(shape).toEqual({ t: 'call', op: 'ask', kind: 'ready', issues: ['card:unrecognized_keys badge'] });
    expect(JSON.stringify(shape)).not.toContain('secret');
  });

  it('turns peer-chosen words and odd field names into placeholders', () => {
    expect(unreadableShape({ t: 'hello there', run: RUN })).toEqual({ t: 'other', issues: expect.any(Array) });
    const shape = unreadableShape({ t: 'started', run: RUN, ok: true, 'a reply text': 1 });
    expect(shape.t).toBe('started');
    expect(shape.issues).toEqual(['(root):unrecognized_keys *']);
  });

  it('reports the closest branch of the conductor union', () => {
    expect(unreadableShape({ t: 'stopped', run: RUN, by: 'developer' }).issues).toEqual(['by:invalid_value']);
    expect(unreadableShape(null)).toEqual({ t: 'other', issues: expect.any(Array) });
  });

  it('routes each side’s messages and reports the rest', () => {
    const seen: string[] = [];
    const to = {
      tester: () => seen.push('tester'),
      conductor: () => seen.push('conductor'),
      unreadable: (shape: { t: string }) => seen.push(`unreadable ${shape.t}`),
    };
    routeMessage({ t: 'stop', run: RUN }, to);
    routeMessage({ t: 'stopped', run: RUN, by: 'tester' }, to);
    routeMessage({ t: 'call', run: RUN, id: ID, op: 'teleport' }, to);
    expect(seen).toEqual(['tester', 'conductor', 'unreadable call']);
  });
});
