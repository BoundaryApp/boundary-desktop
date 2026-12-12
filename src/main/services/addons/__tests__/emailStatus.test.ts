import { describe, expect, it } from 'vitest';
import { emailStatusError, parseEmailStatus } from '../emailStatus';

// Shapes from the stack's email_addon.py `status` at v0.3.19 (synthetic data).

describe('parseEmailStatus', () => {
  it('reads the status object', () => {
    const out = JSON.stringify({
      last_indexed: '2026-11-11T14:00:00Z',
      messages: 12,
      accounts: { work: { messages: 9, failed: null }, home: { messages: 3, failed: 5 } },
      skipped: { spare: 'no mailboxes chosen yet' },
    });
    expect(parseEmailStatus(`${out}\n`)).toEqual({
      lastIndexed: '2026-11-11T14:00:00Z',
      messages: 12,
      accounts: { work: { messages: 9, failed: null }, home: { messages: 3, failed: 5 } },
      skipped: { spare: 'no mailboxes chosen yet' },
    });
  });

  it('reads the object printed before the first pass', () => {
    const out = JSON.stringify({ last_indexed: null, messages: 0, accounts: { work: { messages: 0, failed: null } }, skipped: {} });
    expect(parseEmailStatus(out)).toMatchObject({ lastIndexed: null, messages: 0 });
  });

  it('drops ids that aren’t slugs and failure codes other than 4 and 5', () => {
    const out = JSON.stringify({
      last_indexed: null,
      messages: 0,
      accounts: { 'Not A Slug': { messages: 1, failed: null }, work: { messages: 1, failed: 3 } },
      skipped: { '../x': 'r', home: 7 },
    });
    expect(parseEmailStatus(out)).toEqual({
      lastIndexed: null,
      messages: 0,
      accounts: { work: { messages: 1, failed: null } },
      skipped: {},
    });
  });

  it('returns null for an error object, other shapes and non-JSON', () => {
    const error = JSON.stringify({ error: 'index_unreadable', message: 'the mail index can’t be read' });
    expect(parseEmailStatus(error)).toBeNull();
    expect(emailStatusError(error)).toBe('index_unreadable');
    expect(parseEmailStatus('{"last_indexed": "soon", "messages": 0, "accounts": {}, "skipped": {}}')).toBeNull();
    expect(parseEmailStatus('{"messages": 0}')).toBeNull();
    expect(parseEmailStatus('')).toBeNull();
    expect(emailStatusError('nope')).toBeNull();
  });
});
