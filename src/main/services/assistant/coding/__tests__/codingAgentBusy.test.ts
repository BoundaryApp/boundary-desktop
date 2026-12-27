import { describe, expect, it, vi } from 'vitest';
import {
  activeSessionIds,
  activeSessionInfo,
  busySessionIds,
  codingAgentBusy,
  isCodingAgentTool,
  sessionTitles,
} from '../codingAgentBusy';

function json(body: unknown, ok = true): Response {
  return { ok, json: async () => body } as Response;
}

/** OpenCode 1.x answers paths it has no route for from its `/*` web UI route: HTML, status 200. */
function webUi(): Response {
  return {
    ok: true,
    json: async () => {
      throw new SyntaxError('Unexpected token < in JSON');
    },
  } as unknown as Response;
}

/** OpenCode 1.x (stack v0.3.22 and earlier): `/session/status` and `/session`. */
function openCode1(routes: Record<string, unknown>) {
  return vi.fn(async (url: string) => {
    const path = new URL(url).pathname;
    return path in routes ? json(routes[path]) : webUi();
  });
}

/** OpenCode 2.x (stack v0.3.23): `/api/...`; the 1.x paths answer 404. */
function openCode2(active: Record<string, unknown>, sessions: Record<string, unknown> = {}) {
  return vi.fn(async (url: string) => {
    const path = new URL(url).pathname;
    if (path === '/api/session/active') return json({ data: active });
    const id = /^\/api\/session\/([^/]+)$/.exec(path)?.[1];
    if (id && id in sessions) return json({ data: sessions[id] });
    return json({ name: 'NotFound' }, false);
  });
}

describe('busySessionIds', () => {
  it('returns ids whose status is not idle', () => {
    expect(
      busySessionIds({
        ses_b: { type: 'busy' },
        ses_a: { type: 'retry', attempt: 2 },
        ses_c: { type: 'idle' },
      })
    ).toEqual(['ses_a', 'ses_b']);
  });

  it('ignores shapes it does not recognise', () => {
    expect(busySessionIds(null)).toEqual([]);
    expect(busySessionIds([{ id: 'x' }])).toEqual([]);
    expect(busySessionIds({ ses: { other: true } })).toEqual([]);
  });
});

describe('sessionTitles', () => {
  it('maps busy ids to titles, falling back to the id', () => {
    expect(
      sessionTitles(
        [
          { id: 'a', title: 'hermes-delegate-1234abcd' },
          { id: 'b', title: '  ' },
          { id: 'c', title: 'idle one' },
        ],
        ['a', 'b']
      )
    ).toEqual(['hermes-delegate-1234abcd', 'b']);
  });
});

describe('activeSessionIds', () => {
  it('reads the running ids from OpenCode 2.x’s body', () => {
    expect(activeSessionIds({ data: { ses_b: { type: 'running' }, ses_a: { type: 'running' } } })).toEqual([
      'ses_a',
      'ses_b',
    ]);
    expect(activeSessionIds({ data: {} })).toEqual([]);
  });

  it('is null for any other body, so the 1.x paths are asked', () => {
    expect(activeSessionIds(null)).toBeNull();
    expect(activeSessionIds({ s1: { type: 'busy' } })).toBeNull();
    expect(activeSessionIds({ data: [] })).toBeNull();
    expect(activeSessionIds([{ id: 'x' }])).toBeNull();
  });
});

describe('activeSessionInfo', () => {
  it('reads the title and parent, trimming a blank title away', () => {
    expect(activeSessionInfo({ data: { id: 'a', title: ' Fix it ', parentID: 'p' } })).toEqual({
      title: 'Fix it',
      parentID: 'p',
    });
    expect(activeSessionInfo({ data: { id: 'a', title: '  ' } })).toEqual({ title: null, parentID: null });
    expect(activeSessionInfo(null)).toBeNull();
  });
});

describe('codingAgentBusy on OpenCode 1.x', () => {
  it('asks OpenCode with basic auth and reports busy sessions by title', async () => {
    const fetchFn = openCode1({
      '/session/status': { s1: { type: 'busy' } },
      '/session': [{ id: 's1', title: 'Fix header layout' }],
    });
    const busy = await codingAgentBusy({ fetchFn, port: 14096, username: 'opencode', password: 'pw' });
    expect(busy).toEqual({ busy: true, sessions: ['Fix header layout'] });
    const urls = fetchFn.mock.calls.map(([url]) => url);
    expect(urls).toEqual([
      'http://127.0.0.1:14096/api/session/active',
      'http://127.0.0.1:14096/session/status',
      'http://127.0.0.1:14096/session',
    ]);
    for (const [, init] of fetchFn.mock.calls as unknown as Array<[string, RequestInit]>) {
      expect((init.headers as Record<string, string>).Authorization).toBe(
        `Basic ${Buffer.from('opencode:pw').toString('base64')}`
      );
    }
  });

  it('is not busy when every session is idle', async () => {
    const fetchFn = openCode1({ '/session/status': { s1: { type: 'idle' } } });
    expect(await codingAgentBusy({ fetchFn, port: 1, password: '' })).toEqual({
      busy: false,
      sessions: [],
    });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
});

describe('codingAgentBusy on OpenCode 2.x', () => {
  it('reports running sessions by title from /api/session/{id}', async () => {
    const fetchFn = openCode2(
      { ses_1: { type: 'running' } },
      { ses_1: { id: 'ses_1', title: 'Fix header layout', time: { busy: 1 } } }
    );
    const busy = await codingAgentBusy({ fetchFn, port: 14096, password: 'pw' });
    expect(busy).toEqual({ busy: true, sessions: ['Fix header layout'] });
    const urls = fetchFn.mock.calls.map(([url]) => url);
    expect(urls).toEqual([
      'http://127.0.0.1:14096/api/session/active',
      'http://127.0.0.1:14096/api/session/ses_1',
    ]);
    const [, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>).Authorization).toBe(
      `Basic ${Buffer.from('opencode:pw').toString('base64')}`
    );
  });

  it('is not busy when no session runs, without asking the 1.x paths', async () => {
    const fetchFn = openCode2({});
    expect(await codingAgentBusy({ fetchFn, port: 1, password: '' })).toEqual({
      busy: false,
      sessions: [],
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('names a subagent’s parent task once, and falls back to the id without a title', async () => {
    const fetchFn = openCode2(
      { ses_p: { type: 'running' }, ses_c: { type: 'running' }, ses_x: { type: 'running' } },
      {
        ses_p: { id: 'ses_p', title: 'Refactor parser' },
        ses_c: { id: 'ses_c', title: 'Explore tests', parentID: 'ses_p' },
      }
    );
    const busy = await codingAgentBusy({ fetchFn, port: 1, password: '' });
    expect(busy).toEqual({ busy: true, sessions: ['Refactor parser', 'ses_x'] });
  });

  it('treats an unreachable or unauthorised coding agent as not busy', async () => {
    const refused = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    expect((await codingAgentBusy({ fetchFn: refused, port: 1, password: '' })).busy).toBe(false);
    const unauthorised = vi.fn(async () => json({}, false));
    expect((await codingAgentBusy({ fetchFn: unauthorised, port: 1, password: '' })).busy).toBe(
      false
    );
  });
});

describe('a chat turn waiting on a coding task (G10-2)', () => {
  it('matches the tools that start, continue or wait on a task', () => {
    expect(isCodingAgentTool('coding_start_task')).toBe(true);
    expect(isCodingAgentTool('mcp_opencode_coding_continue_task')).toBe(true);
    expect(isCodingAgentTool('coding_wait_for_task')).toBe(true);
    expect(isCodingAgentTool('coding_list_roots')).toBe(false);
    expect(isCodingAgentTool('read_file')).toBe(false);
  });

  it('is busy while a running chat turn’s last tool is a coding tool, even when OpenCode is idle', async () => {
    const fetchFn = vi.fn(async () => json({ s1: { type: 'idle' } }));
    const busy = await codingAgentBusy({
      fetchFn,
      port: 1,
      password: '',
      runningToolNames: () => ['read_file', 'coding_wait_for_task'],
    });
    expect(busy.busy).toBe(true);
    expect(busy.sessions).toEqual(['A chat’s coding task']);
  });

  it('is not busy when no running turn is on a coding tool', async () => {
    const fetchFn = vi.fn(async () => json({}));
    const busy = await codingAgentBusy({
      fetchFn,
      port: 1,
      password: '',
      runningToolNames: () => ['read_file'],
    });
    expect(busy).toEqual({ busy: false, sessions: [] });
  });
});
