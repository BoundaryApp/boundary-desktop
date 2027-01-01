import { isRecord } from '../../../../shared/utils/isRecord';
import type { OpenCodeClient } from './openCodeClient';

/** The OpenCode session a coding task runs in. */
export interface TaskSession {
  id: string;
  /** When its current run began, in OpenCode's clock; null before its first run. */
  busyAt: number | null;
  /** The folder it works in. */
  directory: string | null;
}

/** `opencode-mcp` names each task's session this way, in the session's `metadata.title`. */
function delegateName(taskId: string): string {
  return `hermes-delegate-${taskId.slice(0, 8)}`;
}

function rows(body: unknown): Record<string, unknown>[] {
  return isRecord(body) && Array.isArray(body.data) ? body.data.filter(isRecord) : [];
}

function asSession(row: Record<string, unknown>): TaskSession | null {
  if (typeof row.id !== 'string') return null;
  const busy = isRecord(row.time) ? row.time.busy : null;
  const directory = isRecord(row.location) ? row.location.directory : null;
  return {
    id: row.id,
    busyAt: typeof busy === 'number' ? busy : null,
    directory: typeof directory === 'string' ? directory : null,
  };
}

const sessionsOf = (from: readonly Record<string, unknown>[]): TaskSession[] =>
  from.map(asSession).filter((session): session is TaskSession => session !== null);

const titleOf = (row: Record<string, unknown>): unknown => (isRecord(row.metadata) ? row.metadata.title : null);

/** One session, or null when OpenCode doesn't have it. */
export async function getSession(client: OpenCodeClient, id: string): Promise<TaskSession | null> {
  const body = await client.getJson(`/api/session/${encodeURIComponent(id)}`);
  return isRecord(body) && isRecord(body.data) ? asSession(body.data) : null;
}

/** The 50 newest root sessions. A subagent's session inherits the metadata, hence `parentID=null`. */
async function newestRoots(client: OpenCodeClient): Promise<Record<string, unknown>[]> {
  return rows(await client.getJson('/api/session?parentID=null&order=desc&limit=50'));
}

/**
 * The task's session among the 50 newest root sessions, or null for none or more than one.
 * `search` can't find it: OpenCode 2.x searches the title, which it writes itself.
 */
export async function findTaskSession(client: OpenCodeClient, taskId: string): Promise<TaskSession | null> {
  const name = delegateName(taskId);
  const found = (await newestRoots(client)).filter((row) => titleOf(row) === name);
  return found.length === 1 ? asSession(found[0]) : null;
}

/** Names of the task sessions some chat's turn is known to have started. */
const claimed = new Set<string>();
/** The first task in the session of each task that continued another. */
const firstTasks = new Map<string, string>();

/** The task whose name the session keeps, however often it was continued since. */
export function firstTaskOf(taskId: string): string {
  return firstTasks.get(taskId) ?? taskId;
}

export function noteContinued(taskId: string, continues: string): void {
  firstTasks.set(taskId, firstTaskOf(continues));
}

/** A turn learned this task's id, so no other turn's lost call can be the one that started it. */
export function claimTask(taskId: string): void {
  claimed.add(delegateName(taskId));
}

/** This computer's clock and OpenCode's can differ, more so on another computer. */
const CLOCK_SLACK_MS = 10_000;

/**
 * The session a `coding_*` call reached when its answer, with the task's id, was lost: the one
 * session `opencode-mcp` made since the call that no turn knows, holding exactly the call's prompt.
 * A folder can't tell two chats' tasks apart. Null for none or more than one.
 */
export async function findPromptSession(
  client: OpenCodeClient,
  call: { prompt: string; since: number; continues: string | null }
): Promise<TaskSession | null> {
  const since = call.since - CLOCK_SLACK_MS;
  let candidates: TaskSession[];
  if (call.continues) {
    const continued = await findTaskSession(client, firstTaskOf(call.continues));
    candidates = continued ? [continued] : [];
  } else {
    candidates = (await newestRoots(client)).flatMap((row): TaskSession[] => {
      const title = titleOf(row);
      const created = isRecord(row.time) ? row.time.created : null;
      if (typeof title !== 'string' || !/^hermes-delegate-[0-9a-f]{8}$/.test(title) || claimed.has(title)) return [];
      return typeof created === 'number' && created >= since ? sessionsOf([row]) : [];
    });
  }
  // `opencode-mcp` trims the prompt it sends.
  const prompt = call.prompt.trim();
  const holds = await Promise.all(
    candidates.map(async ({ id }) =>
      rows(await client.getJson(`/api/session/${encodeURIComponent(id)}/message?order=desc&limit=20`)).some(
        ({ type, text, time }) =>
          type === 'user' && text === prompt && isRecord(time) && typeof time.created === 'number' && time.created >= since
      )
    )
  );
  const found = candidates.filter((_, index) => holds[index]);
  return found.length === 1 ? found[0] : null;
}

/** Subagents run in child sessions, and may start their own (`opencode-mcp` checks three levels). */
const SUBAGENT_DEPTH = 3;

export async function childSessions(client: OpenCodeClient, sessionId: string): Promise<TaskSession[]> {
  const all: TaskSession[] = [];
  let level = [sessionId];
  for (let depth = 0; depth < SUBAGENT_DEPTH && level.length > 0; depth += 1) {
    const bodies = await Promise.all(
      level.map((id) => client.getJson(`/api/session?parentID=${encodeURIComponent(id)}&order=desc&limit=50`))
    );
    const found = sessionsOf(bodies.flatMap(rows));
    level = found.map(({ id }) => id);
    all.push(...found);
  }
  return all;
}

export async function childSessionIds(client: OpenCodeClient, sessionId: string): Promise<string[]> {
  return (await childSessions(client, sessionId)).map(({ id }) => id);
}

/** The folders the 50 newest root sessions work in. */
export async function sessionDirectories(client: OpenCodeClient): Promise<string[]> {
  const found = sessionsOf(await newestRoots(client));
  return [...new Set(found.flatMap(({ directory }) => (directory ? [directory] : [])))];
}

/** A command an agent or the user started in a folder. `path` is its address in OpenCode's API. */
export interface RunningCommand {
  path: string;
  sessionId: string | null;
}

/** The commands that run in exactly this folder, or null when OpenCode didn't list them. */
export async function runningCommands(client: OpenCodeClient, directory: string): Promise<RunningCommand[] | null> {
  const where = `location%5Bdirectory%5D=${encodeURIComponent(directory)}`;
  const body = await client.getJson(`/api/shell?${where}`);
  if (!isRecord(body) || !Array.isArray(body.data)) return null;
  return rows(body).flatMap(({ id, status, metadata }) =>
    typeof id === 'string' && status === 'running'
      ? [
          {
            path: `/api/shell/${encodeURIComponent(id)}?${where}`,
            sessionId: isRecord(metadata) && typeof metadata.sessionID === 'string' ? metadata.sessionID : null,
          },
        ]
      : []
  );
}
