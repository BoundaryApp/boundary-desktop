import { describe, expect, it } from 'vitest';
import { parseChannelFile } from '../channelFile';

const DIGEST = `sha256:${'a1'.repeat(32)}`;
const N8N_REF = `n8nio/n8n:2.50.16@${DIGEST}`;

function entry(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'n8n',
    version: '2.50.16',
    images: { N8N_IMAGE: N8N_REF },
    stack: ['v0.3.25'],
    migrates: false,
    summary: ['Fixes a crash when a workflow is saved.'],
    notes: 'https://example.com/n8n',
    ...extra,
  };
}

function file(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 1,
    channel: 'stable',
    serial: 5,
    issued: '2026-12-28T18:00:00Z',
    expires: '2027-03-28T18:00:00Z',
    addons: [entry()],
    ...extra,
  };
}

/** The one entry's result: what it parsed to, or why it was dropped. */
function parseEntry(extra: Record<string, unknown>) {
  const parsed = parseChannelFile(file({ addons: [entry(extra)] }), 'stable');
  if (!parsed) throw new Error('the whole file was refused');
  return parsed.file.addons[0] ?? parsed.dropped[0].reason;
}

describe('parseChannelFile, the whole file', () => {
  it('reads a file and its entry', () => {
    expect(parseChannelFile(file(), 'stable')).toEqual({
      file: {
        channel: 'stable',
        serial: 5,
        issued: '2026-12-28T18:00:00Z',
        expires: '2027-03-28T18:00:00Z',
        addons: [
          {
            id: 'n8n',
            version: '2.50.16',
            key: 'N8N_IMAGE',
            ref: N8N_REF,
            stack: ['v0.3.25'],
            migrates: false,
            summary: ['Fixes a crash when a workflow is saved.'],
            notes: 'https://example.com/n8n',
          },
        ],
      },
      dropped: [],
    });
  });

  it.each([
    ['another schema', { schema: 2 }],
    ['a schema that is text', { schema: '1' }],
    ['the other channel', { channel: 'beta' }],
    ['no channel', { channel: undefined }],
    ['a serial of 0', { serial: 0 }],
    ['a fractional serial', { serial: 1.5 }],
    ['a serial past the safe integers', { serial: Number.MAX_SAFE_INTEGER + 1 }],
    ['a serial that is text', { serial: '5' }],
    ['an issued that is not a date', { issued: 'yesterday' }],
    ['an issued with no time zone', { issued: '2026-12-28T18:00:00' }],
    ['no expires', { expires: undefined }],
    ['an expires that is not a date', { expires: '2027-13-45T00:00:00Z' }],
    ['an expires equal to issued', { expires: '2026-12-28T18:00:00Z' }],
    ['an expires before issued', { expires: '2026-12-27T18:00:00Z' }],
  ])('refuses %s', (_name, extra) => {
    expect(parseChannelFile(file(extra), 'stable')).toBeNull();
  });

  it.each([[null], [[]], ['{}'], [undefined]])('refuses %j', (value) => {
    expect(parseChannelFile(value, 'stable')).toBeNull();
  });

  it('gives no entries without an addons list', () => {
    expect(parseChannelFile(file({ addons: undefined }), 'stable')?.file.addons).toEqual([]);
    expect(parseChannelFile(file({ addons: {} }), 'stable')?.file.addons).toEqual([]);
  });

  it('ignores the app and stack sections and fields it does not know', () => {
    const parsed = parseChannelFile(
      file({
        app: { version: '0.2.0', rollout: 25, blocked: ['0.1.3'], feeds: { 'darwin-arm64': 'https://example.com/RELEASES.json' } },
        stack: [{ version: 'v0.3.5', kind: 'patch', rollout: 100 }],
        later: true,
        addons: [entry({ rollout: 10 })],
      }),
      'stable'
    );
    expect(parsed).toEqual(parseChannelFile(file(), 'stable'));
  });
});

describe('parseChannelFile, one entry', () => {
  it('drops a bad entry and keeps those around it', () => {
    const parsed = parseChannelFile(file({ addons: [entry(), entry({ id: 'gptr' }), entry({ stack: ['v0.3.26'] })] }), 'stable');
    expect(parsed?.file.addons.map((addon) => addon.stack)).toEqual([['v0.3.25'], ['v0.3.26']]);
    expect(parsed?.dropped).toEqual([{ index: 1, reason: 'addon' }]);
  });

  it('drops one that is not an object', () => {
    expect(parseChannelFile(file({ addons: [null] }), 'stable')?.dropped).toEqual([{ index: 0, reason: 'shape' }]);
  });

  it.each([
    ['another add-on’s key', { TWENTY_IMAGE: N8N_REF }],
    ['a second key', { N8N_IMAGE: N8N_REF, TWENTY_IMAGE: N8N_REF }],
    ['no key', {}],
    ['no images', undefined],
    ['a reference that is not text', { N8N_IMAGE: 1 }],
    ['a reference that is not an image', { N8N_IMAGE: `n8nio/n8n latest:2.50.16@${DIGEST}` }],
    ['no tag', { N8N_IMAGE: `n8nio/n8n@${DIGEST}` }],
  ])('drops %s as an image', (_name, images) => {
    expect(parseEntry({ images })).toBe('image');
  });

  it.each([
    ['no digest', 'n8nio/n8n:2.50.16'],
    ['a short digest', `n8nio/n8n:2.50.16@${DIGEST.slice(0, -1)}`],
    ['an upper-case digest', `n8nio/n8n:2.50.16@sha256:${'A1'.repeat(32)}`],
    ['another algorithm', `n8nio/n8n:2.50.16@sha512:${'a1'.repeat(32)}`],
    ['a line break after it', `${N8N_REF}\n`],
  ])('drops %s', (_name, ref) => {
    expect(parseEntry({ images: { N8N_IMAGE: ref } })).toBe('digest');
  });

  it('drops a version the tag does not name', () => {
    expect(parseEntry({ version: '2.50.17' })).toBe('version');
    expect(parseEntry({ version: undefined })).toBe('version');
    expect(parseEntry({ version: 'latest', images: { N8N_IMAGE: `n8nio/n8n:latest@${DIGEST}` } })).toBe('version');
  });

  it('reads a version from a tag with a v', () => {
    const ref = `ghcr.io/hkuds/lightrag:v1.5.9@${DIGEST}`;
    expect(parseEntry({ id: 'lightrag', version: '1.5.9', images: { LIGHTRAG_IMAGE: ref } })).toMatchObject({ version: '1.5.9', ref });
  });

  it.each([[[]], [undefined], ['v0.3.25'], [['0.3.25']], [['v0.3']], [['v0.3.25', '>=v0.3.0']], [['v0.3.25-rc.1']]])(
    'drops the stack list %j',
    (stack) => {
      expect(parseEntry({ stack })).toBe('shape');
    }
  );

  it('takes one to five summary lines of up to 200 characters', () => {
    const line = 'x'.repeat(200);
    expect(parseEntry({ summary: Array(5).fill(line) })).toMatchObject({ summary: Array(5).fill(line) });
    for (const summary of [[], Array(6).fill('x'), [`${line}x`], [''], ['  '], ['ok', 1], 'ok', undefined]) {
      expect(parseEntry({ summary })).toBe('shape');
    }
  });

  it('reads notes that are not an https URL as none', () => {
    for (const notes of ['http://example.com', 'javascript:alert(1)', 'n8n notes', 1, undefined]) {
      expect(parseEntry({ notes })).toMatchObject({ notes: null });
    }
  });

  it('takes anything but false as migrating', () => {
    for (const migrates of [undefined, 'false', 0, null, true]) {
      expect(parseEntry({ migrates })).toMatchObject({ migrates: true });
    }
    expect(parseEntry({ migrates: false })).toMatchObject({ migrates: false });
  });
});
