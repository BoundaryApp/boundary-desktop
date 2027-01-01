import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenCodeEventStream } from '../openCodeEvents';
import { watchOpenCodeTask, type TaskWatchOptions, type WatchedTask } from '../openCodeTaskWatch';
import { openCodeFake, settle } from './openCodeFake';

const log = vi.hoisted(() => vi.fn());
vi.mock('../../../../persistDebugLog', () => ({ persistDebugLog: log }));

const TASK = '12345678-aaaa-bbbb';
const row = (id: string, title: string) => ({ id, title: 'A written title', metadata: { title }, time: { busy: 400 } });
const ROOTS = '/api/session?parentID=null';

let stop: (() => void) | null = null;

function watch(fake: ReturnType<typeof openCodeFake>, options: Partial<TaskWatchOptions> = {}) {
  const seen: WatchedTask[] = [];
  stop = watchOpenCodeTask(
    { taskId: TASK, startedAt: 500, onChange: (task) => void seen.push(task), ...options },
    { client: fake.client, stream: new OpenCodeEventStream(fake.client) }
  );
  return seen;
}

describe('watchOpenCodeTask', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 1_000 });
    log.mockClear();
  });
  afterEach(() => {
    stop?.();
    vi.useRealTimers();
  });

  it('finds the session by the name in its metadata and follows it', async () => {
    const fake = openCodeFake({
      [ROOTS]: { data: [row('ses_x', 'hermes-delegate-99999999'), row('ses_a', 'hermes-delegate-12345678')] },
    });
    const seen = watch(fake);
    await settle();
    fake.connect();
    await settle();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ startedAt: 500, state: 'working', openCodeSessionId: 'ses_a' });
    fake.emit('session.tool.input.started', { sessionID: 'ses_a', id: 't', name: 'shell' });
    await settle();
    expect(seen.at(-1)?.step).toEqual({ tool: 'shell', detail: '' });
  });

  it('waits for a session created after the tool returned, then gives up', async () => {
    const fake = openCodeFake({ [ROOTS]: { data: [] } });
    watch(fake);
    await vi.advanceTimersByTimeAsync(3_000);
    fake.routes[ROOTS] = { data: [row('ses_a', 'hermes-delegate-12345678')] };
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fake.dials).toHaveLength(1);
    stop?.();

    const never = openCodeFake({ [ROOTS]: { data: [] } });
    watch(never);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(never.gets).toHaveLength(15);
    expect(never.dials).toHaveLength(0);
    expect(log).toHaveBeenCalledWith('coding', 'coding task not followed', { taskId: TASK, reason: 'session not found' });
  });

  it('follows none when two sessions carry the name', async () => {
    const fake = openCodeFake({
      [ROOTS]: { data: [row('ses_a', 'hermes-delegate-12345678'), row('ses_b', 'hermes-delegate-12345678')] },
    });
    watch(fake);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(fake.dials).toHaveLength(0);
  });

  it('skips the search with a known session, and takes the start from OpenCode when the turn has none', async () => {
    const known = openCodeFake();
    watch(known, { openCodeSessionId: 'ses_k' });
    await settle();
    expect(known.gets).toEqual([]);
    expect(known.dials).toHaveLength(1);
    stop?.();

    const earlier = openCodeFake({ [ROOTS]: { data: [row('ses_a', 'hermes-delegate-12345678')] } });
    const seen = watch(earlier, { startedAt: null });
    await settle();
    earlier.connect();
    await settle();
    expect(seen[0].startedAt).toBe(400);
  });

  it('applies events that arrive while the session is read, after it', async () => {
    const fake = openCodeFake();
    let answer: (body: unknown) => void = () => undefined;
    fake.routes['/api/session/ses_k/message'] = new Promise((resolve) => {
      answer = resolve;
    });
    const seen = watch(fake, { openCodeSessionId: 'ses_k' });
    await settle();
    fake.connect();
    fake.emit('session.tool.success', { sessionID: 'ses_k', id: 't' });
    await settle();
    expect(seen).toEqual([]);
    answer({
      data: [{ id: 'm', type: 'assistant', content: [{ type: 'tool', id: 't', name: 'shell', state: { status: 'running', input: { command: 'ls' } } }] }],
    });
    await settle();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ stepRunning: false, step: { tool: 'shell', detail: 'ls' } });
  });

  describe('after a reconnect', () => {
    const KID = '/api/session/ses_kid';
    const shell = { type: 'tool', id: 't', name: 'shell', state: { status: 'running', input: { command: 'ls' } } };

    /** The parent idles while its subagent works, as OpenCode 2.x leaves it. */
    async function reconnect(routes: Record<string, unknown>, before: (fake: ReturnType<typeof openCodeFake>) => void) {
      const fake = openCodeFake({ '/api/session?parentID=ses_k&': { data: [{ id: 'ses_kid' }] } });
      const seen = watch(fake, { openCodeSessionId: 'ses_k' });
      await settle();
      fake.connect();
      await settle();
      before(fake);
      await settle();
      Object.assign(fake.routes, routes);
      fake.streams.at(-1)!.close();
      await settle();
      await vi.advanceTimersByTimeAsync(1_000);
      const count = seen.length;
      fake.connect();
      await settle();
      expect(seen.length).toBeGreaterThan(count);
      return seen.at(-1)!;
    }
    const work = (fake: ReturnType<typeof openCodeFake>) => {
      fake.emit('session.text.ended', { sessionID: 'ses_k', assistantMessageID: 'm', ordinal: 0, text: 'Asking a helper.' });
      fake.emit('session.tool.input.started', { sessionID: 'ses_kid', id: 't', name: 'shell' });
      fake.emit('session.tool.called', { sessionID: 'ses_kid', id: 't', input: { command: 'ls' } });
    };

    it('keeps a subagent’s step and the text written before it', async () => {
      const task = await reconnect(
        {
          '/api/session/ses_k/message': { data: [{ id: 'i', type: 'idle' }] },
          [`${KID}/message`]: { data: [{ id: 'k', type: 'assistant', content: [shell] }] },
        },
        work
      );
      expect(task).toMatchObject({ stepRunning: true, step: { tool: 'shell', detail: 'ls' }, output: 'Asking a helper.' });
    });

    it('drops the step of a subagent that finished meanwhile', async () => {
      const task = await reconnect({ [`${KID}/message`]: { data: [{ id: 'i', type: 'idle' }] } }, work);
      expect(task.stepRunning).toBe(false);
    });

    it('keeps what it held when the reads fail', async () => {
      expect(await reconnect({}, work)).toMatchObject({ stepRunning: true, output: 'Asking a helper.' });
    });

    it.each([
      ['permission', 'waiting-permission'],
      ['form', 'waiting-answer'],
    ])('finds a subagent’s unanswered %s', async (route, state) => {
      const task = await reconnect({ [`${KID}/${route}`]: { data: [{ id: 'w', sessionID: 'ses_kid' }] } }, () => undefined);
      expect(task.state).toBe(state);
    });

    it.each(['permission', 'form'])('drops a %s answered meanwhile', async (route) => {
      const task = await reconnect({ [`${KID}/${route}`]: { data: [] } }, (fake) =>
        route === 'form'
          ? fake.emit('form.created', { form: { id: 'w', sessionID: 'ses_kid' } })
          : fake.emit('permission.asked', { sessionID: 'ses_kid', id: 'w' })
      );
      expect(task.state).toBe('working');
    });
  });

  it('logs no text, input or error message', async () => {
    const fake = openCodeFake();
    watch(fake, { openCodeSessionId: 'ses_k' });
    await settle();
    fake.connect();
    fake.emit('session.text.delta', { sessionID: 'ses_k', assistantMessageID: 'm', ordinal: 0, delta: 'PRIVATE' });
    fake.emit('session.tool.called', { sessionID: 'ses_k', id: 't', input: { command: 'PRIVATE' } });
    fake.emit('session.retry.scheduled', { sessionID: 'ses_k', error: { message: 'PRIVATE' } });
    await settle();
    fake.streams.at(-1)!.error(new Error('PRIVATE'));
    await settle();
    expect(log).toHaveBeenCalledWith('coding', 'opencode stream dropped', expect.anything());
    expect(JSON.stringify(log.mock.calls)).not.toContain('PRIVATE');
  });
});
