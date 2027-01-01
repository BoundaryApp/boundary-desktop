import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OpenCodeClient } from '../openCodeClient';
import { claimTask, noteContinued } from '../openCodeSessions';
import { holdTaskStops, stopOpenCodeTask, type StopTarget } from '../openCodeTaskStop';

const log = vi.hoisted(() => vi.fn());
vi.mock('../../../../persistDebugLog', () => ({ persistDebugLog: log }));

const NOW = 1_000_000;
const TASK = '12345678-aaaa-bbbb';
const START: StopTarget = { taskId: TASK, sessionId: null };

interface Session {
  id: string;
  name?: string;
  parent?: string;
  running?: boolean;
  /** Null until `opencode-mcp` has sent the prompt. */
  busy?: number | null;
  created?: number;
  prompt?: string;
  folder?: string;
}

/**
 * OpenCode 2.5.1 as it behaved in throwaway containers: an interrupt ends one session's run,
 * never its subagents' or a background command, and either of those ending wakes its session.
 */
function openCode(sessions: Session[], commands: Array<{ id: string; session: string | null }> = []) {
  const calls: string[] = [];
  const wake = (id: string | null | undefined): void => {
    const owner = sessions.find((session) => session.id === id);
    if (owner) owner.running = true;
  };
  const row = ({ id, name, busy = NOW, created = NOW, folder = '/work' }: Session) => ({
    id,
    metadata: { title: name ?? 'hermes-delegate-12345678' },
    time: { created, ...(busy === null ? {} : { busy }) },
    location: { directory: folder },
  });
  const fake = {
    sessions,
    commands,
    calls,
    down: false,
    client: async (): Promise<OpenCodeClient> => ({
      base: 'http://oc',
      headers: { Authorization: 'Basic eA==' },
      getJson: async (path) => {
        if (fake.down) throw new TypeError('fetch failed');
        const url = new URL(path, 'http://oc');
        if (url.pathname === '/api/session/active') {
          return { data: Object.fromEntries(sessions.filter((s) => s.running).map((s) => [s.id, { type: 'running' }])) };
        }
        if (url.pathname === '/api/session') {
          const parent = url.searchParams.get('parentID');
          return { data: sessions.filter((s) => (s.parent ?? 'null') === parent).map(row) };
        }
        if (url.pathname === '/api/shell') {
          return { data: commands.map(({ id, session }) => ({ id, status: 'running', metadata: session ? { sessionID: session } : {} })) };
        }
        const [, , , id, part] = url.pathname.split('/');
        const session = sessions.find((s) => s.id === id);
        if (!session) return null;
        if (part === 'message') return { data: session.prompt ? [{ type: 'user', text: session.prompt, time: { created: session.created ?? NOW } }] : [] };
        return { data: row(session) };
      },
      fetchFn: async (url, init) => {
        const { pathname } = new URL(url);
        calls.push(`${init?.method} ${pathname}`);
        const id = pathname.split('/')[3];
        if (init?.method === 'DELETE') {
          const at = commands.findIndex((command) => command.id === id);
          if (at >= 0) wake(commands.splice(at, 1)[0].session);
          return new Response(null, { status: 204 });
        }
        const session = sessions.find((s) => s.id === id);
        const interrupted = session?.running === true;
        if (session) session.running = false;
        if (interrupted) wake(session?.parent);
        return Response.json({ interrupted });
      },
    }),
  };
  return fake;
}

async function stop(fake: ReturnType<typeof openCode>, target: StopTarget = START): Promise<Record<string, unknown>> {
  const done = stopOpenCodeTask(target, { client: fake.client });
  await vi.advanceTimersByTimeAsync(40_000);
  await done;
  return log.mock.calls.at(-1)?.[2] as Record<string, unknown>;
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  log.mockClear();
});
afterEach(() => vi.useRealTimers());

describe('stopOpenCodeTask', () => {
  it('interrupts the task’s session and no other, and logs no folder or text', async () => {
    const fake = openCode([
      { id: 'ses_mine', running: true, prompt: 'secret text' },
      { id: 'ses_other', name: 'hermes-delegate-99999999', running: true },
      { id: 'ses_person', name: 'by hand', running: true },
    ]);
    const outcome = await stop(fake);
    expect(fake.calls).toEqual(['POST /api/session/ses_mine/interrupt']);
    expect(outcome).toMatchObject({ taskId: TASK, openCodeSessionId: 'ses_mine', outcome: 'stopped', interrupts: 1 });
    expect(JSON.stringify(outcome)).not.toMatch(/work|secret/);
  });

  it('stops asking once a task without subagents is idle, so a later prompt runs', async () => {
    const fake = openCode([{ id: 'ses_mine', running: true }]);
    const done = stopOpenCodeTask(START, { client: fake.client });
    await vi.advanceTimersByTimeAsync(600);
    await done;
    fake.sessions[0].running = true;
    await vi.advanceTimersByTimeAsync(40_000);
    expect(fake.calls).toHaveLength(1);
  });

  it('stops subagents, and the parent each of them wakes', async () => {
    const fake = openCode([
      { id: 'ses_mine' },
      { id: 'ses_sub', parent: 'ses_mine' },
      { id: 'ses_subsub', parent: 'ses_sub', running: true },
    ]);
    expect(await stop(fake)).toMatchObject({ outcome: 'stopped' });
    expect(fake.sessions.some((session) => session.running)).toBe(false);
    expect(fake.calls).toContain('POST /api/session/ses_subsub/interrupt');
    expect(fake.calls.at(-1)).toBe('POST /api/session/ses_mine/interrupt');
  });

  it('ends commands the task left in the background, not ones a person or another task runs', async () => {
    const fake = openCode(
      [{ id: 'ses_mine' }, { id: 'ses_other', name: 'hermes-delegate-99999999' }],
      [{ id: 'sh_mine', session: 'ses_mine' }, { id: 'sh_other', session: 'ses_other' }, { id: 'sh_person', session: null }]
    );
    expect(await stop(fake)).toMatchObject({ outcome: 'stopped', commands: 1, interrupts: 1 });
    expect(fake.calls).toEqual(['DELETE /api/shell/sh_mine', 'POST /api/session/ses_mine/interrupt']);
  });

  it('waits for a task OpenCode doesn’t list yet, and for its prompt', async () => {
    const fake = openCode([]);
    setTimeout(() => fake.sessions.push({ id: 'ses_mine', busy: null }), 2_000);
    setTimeout(() => Object.assign(fake.sessions[0], { busy: NOW, running: true }), 9_000);
    expect(await stop(fake)).toMatchObject({ outcome: 'stopped', interrupts: 1 });
  });

  it('stops a continued task in the session it was given', async () => {
    const fake = openCode([{ id: 'ses_old', name: 'hermes-delegate-00000000' }]);
    setTimeout(() => Object.assign(fake.sessions[0], { running: true }), 1_000);
    expect(await stop(fake, { taskId: TASK, sessionId: 'ses_old' })).toMatchObject({ outcome: 'stopped', interrupts: 1 });
  });

  it('leaves a finished task alone', async () => {
    const fake = openCode([{ id: 'ses_mine' }]);
    expect(await stop(fake)).toMatchObject({ outcome: 'already ended', interrupts: 0 });
    expect(fake.calls).toEqual([]);
  });

  it('gives up quietly when OpenCode is down, slow to list or an older version', async () => {
    const fake = openCode([{ id: 'ses_mine', running: true }]);
    fake.down = true;
    expect(await stop(fake)).toMatchObject({ outcome: 'no answer' });
    expect(await stop(openCode([]))).toMatchObject({ outcome: 'not found' });
  });

  it('stops a task once a briefly unreachable OpenCode answers', async () => {
    const fake = openCode([{ id: 'ses_mine', running: true }]);
    fake.down = true;
    setTimeout(() => (fake.down = false), 5_000);
    expect(await stop(fake)).toMatchObject({ outcome: 'stopped' });
  });
});

describe('a later turn that continues the task', () => {
  it('keeps its run, and its stop goes on only when it is refused', async () => {
    for (const refused of [false, true]) {
      const fake = openCode([{ id: 'ses_mine' }]);
      const done = stopOpenCodeTask(START, { client: fake.client });
      await vi.advanceTimersByTimeAsync(1_000);
      const answered = holdTaskStops(TASK);
      fake.sessions[0].running = true;
      await vi.advanceTimersByTimeAsync(2_000);
      expect(fake.calls).toEqual([]);
      answered(refused);
      await vi.advanceTimersByTimeAsync(5_000);
      await done;
      expect(fake.calls).toHaveLength(refused ? 1 : 0);
      expect(log.mock.calls.at(-1)?.[2]).toMatchObject({ outcome: refused ? 'stopped' : 'continued by a later turn' });
    }
  });

  it('is matched through earlier continues, and leaves other tasks’ stops alone', async () => {
    noteContinued('second', TASK);
    noteContinued('third', 'second');
    const mine = openCode([{ id: 'ses_mine', running: true }]);
    const other = openCode([{ id: 'ses_other', name: 'hermes-delegate-99999999', running: true }]);
    mine.down = other.down = true;
    const done = Promise.all([
      stopOpenCodeTask({ taskId: 'second', sessionId: 'ses_mine' }, { client: mine.client }),
      stopOpenCodeTask({ taskId: '99999999-1', sessionId: null }, { client: other.client }),
    ]);
    holdTaskStops('third')(false);
    mine.down = other.down = false;
    await vi.advanceTimersByTimeAsync(5_000);
    await done;
    expect(mine.calls).toEqual([]);
    expect(other.calls).toHaveLength(1);
  });
});

describe('a call whose answer was lost', () => {
  const lost = (prompt: string, continues: string | null = null): StopTarget => ({ prompt, since: NOW, continues });

  it('finds the new session that holds exactly the call’s prompt', async () => {
    const fake = openCode([
      { id: 'ses_same_folder', name: 'hermes-delegate-aaaaaaaa', running: true, prompt: 'other work' },
      { id: 'ses_mine', name: 'hermes-delegate-bbbbbbbb', running: true, prompt: 'fix it' },
      { id: 'ses_person', name: 'by hand', running: true, prompt: 'fix it' },
    ]);
    expect(await stop(fake, lost(' fix it\n'))).toMatchObject({ taskId: null, openCodeSessionId: 'ses_mine', outcome: 'stopped' });
    expect(fake.calls).toEqual(['POST /api/session/ses_mine/interrupt']);
  });

  it('stops nothing when it can’t tell: an older task, another turn’s, or two alike', async () => {
    claimTask('cccccccc-1');
    const older = openCode([{ id: 'a', name: 'hermes-delegate-aaaaaaaa', running: true, prompt: 'fix it', created: NOW - 60_000 }]);
    const known = openCode([{ id: 'c', name: 'hermes-delegate-cccccccc', running: true, prompt: 'fix it' }]);
    const twins = openCode(['dddddddd', 'eeeeeeee'].map((id) => ({ id, name: `hermes-delegate-${id}`, running: true, prompt: 'fix it' })));
    for (const fake of [older, known, twins]) {
      expect(await stop(fake, lost('fix it'))).toMatchObject({ outcome: 'not found' });
      expect(fake.calls).toEqual([]);
    }
  });

  it('stops a continued session only when the new prompt reached it', async () => {
    const session = { id: 'ses_old', running: true, prompt: 'and tests' };
    expect(await stop(openCode([{ ...session }]), lost('and tests', TASK))).toMatchObject({ outcome: 'stopped' });
    noteContinued('continued', TASK);
    expect(await stop(openCode([{ ...session }]), lost('and tests', 'continued'))).toMatchObject({ outcome: 'stopped' });
    expect(await stop(openCode([{ ...session }]), lost('and docs', TASK))).toMatchObject({ outcome: 'not found' });
  });
});
