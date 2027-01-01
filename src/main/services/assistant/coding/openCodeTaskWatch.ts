import { errorName } from '../../../../shared/utils/errorText';
import { persistDebugLog } from '../../../persistDebugLog';
import { openCodeClient, type OpenCodeClient } from './openCodeClient';
import { openCodeEventStream, type OpenCodeEvent, type OpenCodeEventStream } from './openCodeEvents';
import { childSessionIds, findTaskSession, type TaskSession } from './openCodeSessions';
import { OpenCodeTaskState, type TaskSnapshot } from './openCodeTaskState';

/** Follows one coding task's OpenCode session until told to stop. Logs ids and reasons only. */

/** `opencode-mcp` creates the session after `coding_start_task` has returned. */
const FIND_ATTEMPTS = 15;
const FIND_EVERY_MS = 1_000;

/** Subagents read again after a connect. */
const MAX_SUBAGENTS_READ = 20;

/** What OpenCode holds for a session; null for a part that couldn't be read. */
async function readSession(client: OpenCodeClient, id: string) {
  const path = `/api/session/${encodeURIComponent(id)}`;
  const [messages, permissions, forms] = await Promise.all(
    ['message?order=desc&limit=20', 'permission', 'form'].map((part) =>
      client.getJson(`${path}/${part}`).catch((): null => null)
    )
  );
  return { messages, permissions, forms };
}

export interface WatchedTask extends TaskSnapshot {
  startedAt: number;
  openCodeSessionId: string;
}

export interface TaskWatchOptions {
  taskId: string;
  /** Known when the task continues an earlier one. */
  openCodeSessionId?: string | null;
  /** Null for a task started before this turn: its session says when. */
  startedAt: number | null;
  onChange: (task: WatchedTask) => void;
}

export interface TaskWatchDeps {
  client?: () => Promise<OpenCodeClient>;
  stream?: OpenCodeEventStream;
}

export function watchOpenCodeTask(options: TaskWatchOptions, deps: TaskWatchDeps = {}): () => void {
  const { taskId } = options;
  const connect = deps.client ?? openCodeClient;
  const stream = deps.stream ?? openCodeEventStream();
  let stopped = false;
  let unfollow: (() => void) | null = null;
  let wake: (() => void) | null = null;

  const pause = (): Promise<void> =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, FIND_EVERY_MS);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  const find = async (): Promise<TaskSession | null> => {
    if (options.openCodeSessionId) return { id: options.openCodeSessionId, busyAt: null, directory: null };
    for (let attempt = 0; attempt < FIND_ATTEMPTS && !stopped; attempt += 1) {
      if (attempt > 0) await pause();
      if (stopped) return null;
      const session = await connect()
        .then((client) => findTaskSession(client, taskId))
        .catch((): null => null);
      if (session) return session;
    }
    return null;
  };

  const run = async (): Promise<void> => {
    const session = await find();
    if (stopped) return;
    if (!session) {
      persistDebugLog('coding', 'coding task not followed', { taskId, reason: 'session not found' });
      return;
    }
    const client = await connect();
    if (stopped) return;
    const now = Date.now();
    const startedAt = options.startedAt ?? Math.min(session.busyAt ?? now, now);
    const state = new OpenCodeTaskState(session.id, startedAt);
    const changed = (): void => options.onChange({ ...state.snapshot(), startedAt, openCodeSessionId: session.id });

    // Events that arrive while the session is read are applied after it.
    let held: OpenCodeEvent[] | null = null;
    let reads = 0;
    const restore = async (): Promise<void> => {
      reads += 1;
      const attempt = reads;
      held = [];
      const children = await childSessionIds(client, session.id).catch((): string[] => []);
      // The task's own session last, so its latest step wins.
      const ids = [...new Set([...state.sessionIds(), ...children])]
        .filter((id) => id !== session.id)
        .slice(-MAX_SUBAGENTS_READ)
        .concat(session.id);
      const read = await Promise.all(ids.map(async (id) => ({ id, found: await readSession(client, id) })));
      if (stopped || attempt !== reads) return;
      for (const { id, found } of read) state.restore(id, found, Date.now());
      const missed = held ?? [];
      held = null;
      for (const event of missed) state.apply(event, Date.now());
      changed();
    };

    persistDebugLog('coding', 'coding task followed', { taskId, openCodeSessionId: session.id });
    unfollow = stream.follow({
      sessionIds: () => state.sessionIds(),
      onConnected: () => void restore(),
      onEvent: (event) => {
        if (stopped) return;
        if (held) held.push(event);
        else if (state.apply(event, Date.now())) changed();
      },
      onUnavailable: (reason) => {
        persistDebugLog('coding', 'coding task not followed', { taskId, reason });
      },
    });
    if (stopped) unfollow();
  };

  run().catch((error: unknown) => {
    persistDebugLog('coding', 'coding task not followed', { taskId, reason: errorName(error) });
  });

  return () => {
    stopped = true;
    wake?.();
    unfollow?.();
  };
}
