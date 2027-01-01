import { persistDebugLog } from '../../../persistDebugLog';
import { activeSessionIds } from './codingAgentBusy';
import { openCodeClient, type OpenCodeClient } from './openCodeClient';
import {
  childSessions,
  findPromptSession,
  findTaskSession,
  firstTaskOf,
  getSession,
  runningCommands,
  type TaskSession,
} from './openCodeSessions';

/**
 * Stops one coding task in OpenCode 2.x: its session, its subagents and the commands it left
 * running. `opencode-mcp` has no tool for it (stack v0.3.26). Never rejects, and logs ids and
 * counts only.
 *
 * An interrupt ends one session's run and the command it waits on. It leaves subagents running,
 * and commands in the background, where OpenCode also moves any command past its time limit (two
 * minutes by default). When one of those ends, OpenCode wakes the session that started it, so
 * whatever runs is stopped again until the task stays quiet.
 */

const POLL_MS = 500;
const GIVE_UP_MS = 30_000;
/** How long a task that something could still wake, or that may not have begun, has to stay quiet. */
const SETTLE_MS = 3_000;
const POST_TIMEOUT_MS = 5_000;

export type StopTarget =
  | { taskId: string; /** Known when the task continues an earlier one. */ sessionId: string | null }
  /** A call Hermes gave up on, so its answer with the task's id never came. */
  | { prompt: string; since: number; /** The task it continues, if any. */ continues: string | null };

interface PendingStop {
  /** The first task in the session; null while only the prompt is known. */
  first: string | null;
  holds: number;
  /** A later turn continued the task, so what runs in the session is that turn's. */
  taken: boolean;
}
const pending = new Set<PendingStop>();

/**
 * A later turn asks to continue the task: its stops wait for the answer. Call the result with
 * whether `opencode-mcp` refused; the stops then go on, and otherwise they are over.
 */
export function holdTaskStops(taskId: string): (refused: boolean) => void {
  const held = [...pending].filter(({ first }) => first === firstTaskOf(taskId));
  for (const stop of held) stop.holds += 1;
  return (refused) => {
    for (const stop of held) {
      stop.holds -= 1;
      if (!refused) stop.taken = true;
    }
  };
}

export interface TaskStopDeps {
  client?: () => Promise<OpenCodeClient>;
}

async function send(client: OpenCodeClient, method: 'POST' | 'DELETE', path: string): Promise<void> {
  const response = await client.fetchFn(`${client.base}${path}`, {
    method,
    headers: client.headers,
    signal: AbortSignal.timeout(POST_TIMEOUT_MS),
  });
  if (!response.ok && response.status !== 404) throw new Error(`OpenCode answered ${response.status}`);
}

function find(client: OpenCodeClient, target: StopTarget): Promise<TaskSession | null> {
  if (!('taskId' in target)) return findPromptSession(client, target);
  return target.sessionId ? getSession(client, target.sessionId) : findTaskSession(client, target.taskId);
}

/** The commands these sessions started that still run, as paths to delete. Others in the folder are left out. */
async function commandPaths(client: OpenCodeClient, sessions: readonly TaskSession[]): Promise<string[]> {
  const ids = new Set(sessions.map(({ id }) => id));
  const folders = new Set(sessions.flatMap(({ directory }) => (directory ? [directory] : [])));
  const lists = await Promise.all([...folders].map((folder) => runningCommands(client, folder)));
  return lists.flatMap((commands) =>
    (commands ?? []).flatMap(({ path, sessionId }) => (sessionId !== null && ids.has(sessionId) ? [path] : []))
  );
}

export async function stopOpenCodeTask(target: StopTarget, deps: TaskStopDeps = {}): Promise<void> {
  const startedAt = Date.now();
  const connect = deps.client ?? openCodeClient;
  const known = 'taskId' in target ? target.taskId : target.continues;
  const stop: PendingStop = { first: known && firstTaskOf(known), holds: 0, taken: false };
  pending.add(stop);
  /** Sends unless a later turn may own the session by now, which ends this look at it. */
  const act = async (client: OpenCodeClient, method: 'POST' | 'DELETE', path: string): Promise<void> => {
    if (stop.taken || stop.holds > 0) throw new Error('A later turn may have continued the task');
    await send(client, method, path);
  };
  let session: TaskSession | null = null;
  let reached = false;
  let interrupts = 0;
  let commands = 0;
  /** Something of the task ended that OpenCode reports to its session, which wakes it. */
  let wakes = false;
  let quietSince: number | null = null;
  let done: boolean;

  /** One look at the task, stopping what runs. True once nothing does and nothing will. */
  const pass = async (): Promise<boolean> => {
    const client = await connect();
    const active = activeSessionIds(await client.getJson('/api/session/active'));
    if (!active) throw new Error('OpenCode did not list its sessions');
    reached = true;
    const found = (await find(client, target)) ?? session;
    if (!found) return false;
    session = found;
    const children = await childSessions(client, found.id);
    const sessions = [found, ...children];
    const running = sessions.filter(({ id }) => active.includes(id));
    // The sessions first, so none starts another command meanwhile.
    for (const { id } of running) await act(client, 'POST', `/api/session/${encodeURIComponent(id)}/interrupt`);
    interrupts += running.length;
    const paths = await commandPaths(client, sessions);
    for (const path of paths) await act(client, 'DELETE', path);
    commands += paths.length;
    if (children.length > 0 || paths.length > 0) wakes = true;
    if (running.length > 0 || paths.length > 0) {
      quietSince = null;
      return false;
    }
    quietSince ??= Date.now();
    // `opencode-mcp` sends the prompt after it makes the session, so one that never ran is about to.
    if (interrupts === 0 && found.busyAt === null) return false;
    // Its own run was interrupted, and nothing is left that could wake it.
    if (interrupts > 0 && !wakes) return true;
    return Date.now() - quietSince >= SETTLE_MS;
  };

  for (;;) {
    done = await pass().catch(() => false);
    if (done || stop.taken || Date.now() - startedAt >= GIVE_UP_MS) break;
    await new Promise((resolve) => void setTimeout(resolve, POLL_MS));
  }
  pending.delete(stop);
  const stopped = interrupts + commands > 0;
  const failed = session ? 'may still run' : reached ? 'not found' : 'no answer';
  persistDebugLog('coding', 'coding task stop', {
    taskId: 'taskId' in target ? target.taskId : null,
    openCodeSessionId: (session as TaskSession | null)?.id ?? null,
    outcome: stop.taken ? 'continued by a later turn' : done ? (stopped ? 'stopped' : 'already ended') : failed,
    interrupts,
    commands,
    ms: Date.now() - startedAt,
  });
}
