import { describe, expect, it, vi } from 'vitest';
import { createLogCollector, MAX_LINE_CHARS, MAX_SCAN_LINES, TAIL_BYTES } from '../logProbes';

const probe = (over: Partial<{ id: string; file: string; pattern: string; maxLines: number }> = {}) => ({
  id: 'p',
  file: 'debug',
  pattern: 'hit',
  maxLines: 10,
  ...over,
});

function collector(tail: string | Error, scrub = (s: string) => s) {
  const readTail = vi.fn(async () => {
    if (tail instanceof Error) throw tail;
    return tail;
  });
  const collect = createLogCollector({ pathFor: (f) => `/logs/${f}`, readTail, scrub });
  return { collect, readTail };
}

describe('log collector', () => {
  describe('since', () => {
    const START = Date.parse('2026-12-05T10:00:00.000Z');
    const debugLine = (ts: string, n: number) => JSON.stringify({ ts, area: 'circles', message: `hit ${n}` });

    it('leaves out JSON lines stamped before the run’s start and keeps the rest', async () => {
      const { collect } = collector(
        [
          debugLine('2026-11-21T09:00:00.000Z', 1),
          debugLine('2026-12-05T09:59:59.999Z', 2),
          debugLine('2026-12-05T10:00:00.000Z', 3),
          debugLine('2026-12-05T10:05:00.000Z', 4),
        ].join('\n'),
      );
      const [result] = await collect([probe()], START);
      expect(result.lines.map((l) => (JSON.parse(l) as { message: string }).message)).toEqual(['hit 3', 'hit 4']);
    });

    it('reads circles-diagnostics’ t as the line’s time', async () => {
      const { collect } = collector(
        [JSON.stringify({ t: '2026-12-04T10:00:00.000Z', ev: 'hit old' }), JSON.stringify({ t: '2026-12-05T10:01:00.000Z', ev: 'hit new' })].join('\n'),
      );
      const [result] = await collect([probe()], START);
      expect(result.lines).toHaveLength(1);
      expect(result.lines[0]).toContain('hit new');
    });

    it('keeps lines without a time it can read', async () => {
      const { collect } = collector(
        ['hit plain text', JSON.stringify({ ts: 'not a time', m: 'hit bad' }), JSON.stringify({ m: 'hit none' }), '{"ts": "2026-11-21T09:00:00.000Z", hit cut'].join('\n'),
      );
      const [result] = await collect([probe()], START);
      expect(result.lines).toHaveLength(4);
    });

    it('drops a cut JSON line at the top of the file, which has no time', async () => {
      const { collect } = collector(
        ['pid":61505,"area":"circles","message":"hit old"}', debugLine('2026-12-05T10:05:00.000Z', 2)].join('\n'),
      );
      const [result] = await collect([probe()], START);
      expect(result.lines).toHaveLength(1);
      expect(result.lines[0]).toContain('hit 2');
    });

    it('keeps a first line that isn’t the end of a JSON line', async () => {
      const { collect } = collector(['hit plain text', '{"m":"hit json"}'].join('\n'));
      const [result] = await collect([probe()], START);
      expect(result.lines).toHaveLength(2);
    });

    it('keeps every line when no start is given', async () => {
      const { collect } = collector([debugLine('2026-11-21T09:00:00.000Z', 1), debugLine('2026-12-05T10:05:00.000Z', 2)].join('\n'));
      const [result] = await collect([probe()]);
      expect(result.lines).toHaveLength(2);
    });

    it('applies maxLines after leaving out earlier lines', async () => {
      const { collect } = collector(
        [debugLine('2026-12-05T10:01:00.000Z', 1), debugLine('2026-12-05T10:02:00.000Z', 2), debugLine('2026-11-21T09:00:00.000Z', 3)].join('\n'),
      );
      const [result] = await collect([probe({ maxLines: 2 })], START);
      expect(result.lines.map((l) => (JSON.parse(l) as { message: string }).message)).toEqual(['hit 1', 'hit 2']);
    });

    it('prefers ts over t, and keeps a JSON line that isn’t an object', async () => {
      const { collect } = collector(
        [JSON.stringify({ ts: '2026-12-05T10:00:00.000Z', t: '2020-01-01T00:00:00.000Z', m: 'hit both' }), '["hit", 1]'].join('\n'),
      );
      const [result] = await collect([probe()], START);
      expect(result.lines).toHaveLength(2);
    });
  });

  it('matches the scrubbed line, so a redacted value can’t be probed', async () => {
    const { collect } = collector('opened /Users/keith/x', (s) => s.replace('/Users/keith', '[home]'));
    expect(await collect([probe({ pattern: 'keith' })])).toEqual([{ probe: 'p', lines: [] }]);
    expect(await collect([probe({ pattern: 'home' })])).toEqual([{ probe: 'p', lines: ['opened [home]/x'] }]);
  });

  it('returns the last maxLines matching lines, oldest first', async () => {
    const { collect } = collector(['hit 1', 'miss', 'hit 2', 'hit 3', 'hit 4', 'hit 5'].join('\n'));
    expect(await collect([probe({ maxLines: 2 })])).toEqual([{ probe: 'p', lines: ['hit 4', 'hit 5'], truncated: true }]);
  });

  it('cuts each line to 500 characters', async () => {
    const { collect } = collector(`hit ${'x'.repeat(900)}`);
    const [result] = await collect([probe()]);
    expect(MAX_LINE_CHARS).toBe(500);
    expect(result.lines[0]).toHaveLength(500);
  });

  it('reads only the tail', async () => {
    const { collect, readTail } = collector('hit');
    await collect([probe({ file: 'lag-probe' })]);
    expect(readTail).toHaveBeenCalledWith('/logs/lag-probe', TAIL_BYTES);
    expect(TAIL_BYTES).toBe(2_000_000);
  });

  it('scrubs every line', async () => {
    const { collect } = collector('hit /Users/keith/a\nhit /Users/keith/b', (s) => s.replace('/Users/keith', '[home]'));
    const [result] = await collect([probe()]);
    expect(result.lines).toEqual(['hit [home]/a', 'hit [home]/b']);
  });

  it('scrubs before cutting, so a secret split by the cut cannot survive', async () => {
    const { collect } = collector(`hit ${'x'.repeat(494)}/Users/keith`, (s) => s.replace('/Users/keith', '[home]'));
    const [result] = await collect([probe()]);
    expect(result.lines[0]).not.toContain('/Users');
  });

  it('reports a missing file per probe and carries on', async () => {
    const readTail = vi.fn(async (path: string) => {
      if (path.endsWith('circles-diagnostics')) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      return 'hit ok';
    });
    const collect = createLogCollector({ pathFor: (f) => `/logs/${f}`, readTail, scrub: (s) => s });
    expect(
      await collect([probe({ id: 'diag', file: 'circles-diagnostics' }), probe({ id: 'debug' })]),
    ).toEqual([
      { probe: 'diag', lines: [], error: 'No log file yet.' },
      { probe: 'debug', lines: ['hit ok'] },
    ]);
  });

  it('reports another read error by its message', async () => {
    const { collect } = collector(new Error('EACCES: denied'));
    expect(await collect([probe()])).toEqual([{ probe: 'p', lines: [], error: 'EACCES: denied' }]);
  });

  it('tests only the last 20,000 lines of the tail', async () => {
    const lines = Array.from({ length: MAX_SCAN_LINES + 1 }, (_, i) => (i === 0 ? 'hit FIRST' : `hit ${i}`));
    const { collect } = collector(lines.join('\n'));
    const [result] = await collect([probe({ maxLines: 50 })]);
    expect(result.lines).toHaveLength(50);
    expect(MAX_SCAN_LINES).toBe(20_000);
    const [wide] = await collect([probe({ pattern: 'FIRST', maxLines: 50 })]);
    expect(wide.lines).toEqual([]);
  });

  it('scrubs a read error’s message', async () => {
    const { collect } = collector(new Error("EACCES: permission denied, open '/Users/keith/x'"), (s) =>
      s.replace('/Users/keith', '[home]'),
    );
    const [result] = await collect([probe()]);
    expect(result.error).toBe("EACCES: permission denied, open '[home]/x'");
  });

  it('masks token-shaped strings before testing, so a probe for them shows the hit and not the token', async () => {
    const token = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl'; // gitleaks:allow
    const readTail = vi.fn(async () => `{"message":"key ${token}"}\nok line\n`);
    const collect = createLogCollector({ pathFor: (f) => `/logs/${f}`, readTail, scrub: (s) => s });
    const [result] = await collect([{ id: 'secrets', file: 'debug', pattern: 'eyJ', maxLines: 5 }]);
    expect(result.lines).toEqual(['{"message":"key eyJ[masked]"}']);
    expect(JSON.stringify(result)).not.toContain('hbGci');
  });

  describe('scoped to a run', () => {
    const since = Date.parse('2026-12-05T10:00:00.000Z');
    const iso = (offsetMs: number) => new Date(since + offsetMs).toISOString();

    it('drops lines from before since, by ts or t', async () => {
      const { collect } = collector(
        [
          JSON.stringify({ ts: iso(-1000), m: 'hit old ts' }),
          JSON.stringify({ t: iso(-1000), m: 'hit old t' }),
          JSON.stringify({ ts: since - 1, m: 'hit old epoch' }),
          JSON.stringify({ ts: iso(0), m: 'hit new ts' }),
          JSON.stringify({ t: iso(5), m: 'hit new t' }),
          JSON.stringify({ ts: since + 5, m: 'hit new epoch' }),
        ].join('\n'),
      );
      const [result] = await collect([probe()], since);
      expect(result.lines.map((l) => JSON.parse(l).m)).toEqual(['hit new ts', 'hit new t', 'hit new epoch']);
    });

    it('keeps lines with no time', async () => {
      const { collect } = collector(['hit plain', '{"m":"hit json"}', '{"ts":"nope","m":"hit bad"}', '{broken hit'].join('\n'));
      const [result] = await collect([probe()], since);
      expect(result.lines).toHaveLength(4);
    });

    it('does not filter without since', async () => {
      const { collect } = collector(JSON.stringify({ ts: iso(-1e9), m: 'hit' }));
      expect((await collect([probe()]))[0].lines).toHaveLength(1);
    });

    it('flags a probe that hit maxLines', async () => {
      const { collect } = collector(['hit 1', 'hit 2', 'hit 3'].join('\n'));
      expect(await collect([probe({ maxLines: 2 })])).toEqual([{ probe: 'p', lines: ['hit 2', 'hit 3'], truncated: true }]);
      expect(await collect([probe({ maxLines: 3 })])).toEqual([{ probe: 'p', lines: ['hit 1', 'hit 2', 'hit 3'] }]);
    });

    it('counts truncation after the time filter', async () => {
      const { collect } = collector(
        [JSON.stringify({ ts: iso(-1), m: 'hit a' }), JSON.stringify({ ts: iso(1), m: 'hit b' })].join('\n'),
      );
      const [result] = await collect([probe({ maxLines: 1 })], since);
      expect(result.truncated).toBeUndefined();
      expect(result.lines).toHaveLength(1);
    });
  });
});
