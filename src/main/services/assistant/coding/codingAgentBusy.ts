import type { CodingAgentBusy } from '../../../../shared/types/codingFolders';
import { getStackEndpoints, getStackFiles } from '../../stackHost/activeStack';
import { readStackEnv } from '../stackEnv';
import { runningTurnToolNames } from '../hermes/hermesRunningTurns';
import { isRecord } from '../../../../shared/utils/isRecord';

/**
 * Whether the coding agent is mid-task (ADR 0028 §7). Recreating `opencode-mcp` loses its
 * in-memory tasks, so a grant asks first. `opencode-mcp` can't list tasks yet (change request
 * 0003 R3), so Boundary checks two things: OpenCode's running sessions, and its own running
 * chat turns, since a task can wait in `opencode-mcp` while OpenCode's session is idle between
 * prompts.
 *
 * OpenCode 2.x (stack v0.3.23) lists running sessions at `GET /api/session/active` and one
 * session at `GET /api/session/{id}`. OpenCode 1.x (stack v0.3.22 and earlier) has neither: its
 * `/*` route serves the web UI, so the probe gets HTML, not the 2.x shape. Boundary then asks
 * 1.x's `GET /session/status` and `GET /session`, which 2.x answers with 404.
 */

/** Tools that start, continue or wait on an `opencode-mcp` task. */
const CODING_AGENT_TOOL = /(^|[^a-z])coding_(start_task|continue_task|wait_for_task)$/i;

export function isCodingAgentTool(name: string): boolean {
  return CODING_AGENT_TOOL.test(name.trim());
}

/** What the busy prompt names for a chat turn on a coding tool. */
const CHAT_CODING_TASK = 'A chat’s coding task';

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

/** OpenCode 1.x: session ids whose status isn't idle. The body maps id → `{ type: 'idle' | 'busy' | … }`. */
export function busySessionIds(body: unknown): string[] {
  if (!isRecord(body)) return [];
  return Object.entries(body)
    .filter(([, status]) => {
      const type =
        status && typeof status === 'object' ? (status as { type?: unknown }).type : status;
      return typeof type === 'string' && type !== 'idle';
    })
    .map(([id]) => id)
    .sort();
}

/** OpenCode 1.x: titles for the busy ids from `GET /session` (an array of `{ id, title }`). */
export function sessionTitles(body: unknown, ids: readonly string[]): string[] {
  if (!Array.isArray(body)) return [];
  const wanted = new Set(ids);
  return body
    .filter(
      (row): row is { id: string; title?: unknown } =>
        Boolean(row) && typeof row === 'object' && wanted.has((row as { id?: unknown }).id as string)
    )
    .map((row) => (typeof row.title === 'string' && row.title.trim() ? row.title.trim() : row.id));
}

export interface CodingAgentBusyOptions {
  fetchFn?: FetchFn;
  port?: number;
  username?: string;
  password?: string;
  timeoutMs?: number;
  /** The last tool of each running chat turn. */
  runningToolNames?: () => readonly string[];
}

/**
 * OpenCode 2.x's `GET /api/session/active` body (`{ data: { [id]: { type: 'running' } } }`):
 * the running session ids, or null for any other body, such as 1.x's web UI.
 */
export function activeSessionIds(body: unknown): string[] | null {
  if (!isRecord(body)) return null;
  const data = body.data;
  if (!isRecord(data)) return null;
  return Object.keys(data).sort();
}

/** A session from OpenCode 2.x's `GET /api/session/{id}` (`{ data: { id, title?, parentID? } }`). */
export function activeSessionInfo(body: unknown): { title: string | null; parentID: string | null } | null {
  if (!body || typeof body !== 'object') return null;
  const data = (body as { data?: unknown }).data;
  if (!data || typeof data !== 'object') return null;
  const { title, parentID } = data as { title?: unknown; parentID?: unknown };
  return {
    title: typeof title === 'string' && title.trim() ? title.trim() : null,
    parentID: typeof parentID === 'string' ? parentID : null,
  };
}

/** The JSON body of a 2xx answer, or null for any other status or a body that isn't JSON. */
async function getJson(fetchFn: FetchFn, url: string, auth: string, timeoutMs: number) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchFn(url, {
      headers: { Authorization: `Basic ${auth}` },
      signal: controller.signal,
    });
    if (!response.ok) return null;
    try {
      return (await response.json()) as unknown;
    } catch {
      return null;
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Titles for OpenCode 2.x's running sessions. A subagent's child session is listed while it
 * runs; it's left out when its parent is listed too, so the prompt names the task once.
 */
async function activeSessionTitles(
  fetchFn: FetchFn,
  base: string,
  auth: string,
  timeoutMs: number,
  ids: readonly string[]
): Promise<string[]> {
  const listed = new Set(ids);
  const titles = await Promise.all(
    ids.map(async (id) => {
      let info: ReturnType<typeof activeSessionInfo> = null;
      try {
        info = activeSessionInfo(
          await getJson(fetchFn, `${base}/api/session/${encodeURIComponent(id)}`, auth, timeoutMs)
        );
      } catch {
        /* titles are a nicety */
      }
      if (info?.parentID && listed.has(info.parentID)) return null;
      return info?.title ?? id;
    })
  );
  return titles.filter((title): title is string => title !== null);
}

/** Unreachable or unauthorised counts as not busy: a stopped coding agent runs no task. */
export async function codingAgentBusy(
  options: CodingAgentBusyOptions = {}
): Promise<CodingAgentBusy> {
  const env = options.password === undefined ? await readStackEnv(getStackFiles(), 'stack', '.env') : {};
  // 2.x always signs in as `opencode`; stack v0.3.23's hook removes OPENCODE_SERVER_USERNAME.
  const username = options.username ?? env.OPENCODE_SERVER_USERNAME ?? 'opencode';
  const password = options.password ?? env.OPENCODE_SERVER_PASSWORD ?? '';
  const endpoints = getStackEndpoints();
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? 5_000;
  const auth = Buffer.from(`${username}:${password}`).toString('base64');
  const base = options.port === undefined ? endpoints.url('opencode') : endpoints.portUrl(options.port);
  const chat = (options.runningToolNames ?? runningTurnToolNames)().some(isCodingAgentTool)
    ? [CHAT_CODING_TASK]
    : [];
  try {
    const active = activeSessionIds(await getJson(fetchFn, `${base}/api/session/active`, auth, timeoutMs));
    if (active) {
      if (active.length === 0) return { busy: chat.length > 0, sessions: chat };
      return {
        busy: true,
        sessions: [...(await activeSessionTitles(fetchFn, base, auth, timeoutMs, active)), ...chat],
      };
    }
    const ids = busySessionIds(await getJson(fetchFn, `${base}/session/status`, auth, timeoutMs));
    if (ids.length === 0) return { busy: chat.length > 0, sessions: chat };
    let titles: string[] = [];
    try {
      titles = sessionTitles(await getJson(fetchFn, `${base}/session`, auth, timeoutMs), ids);
    } catch {
      /* titles are a nicety */
    }
    return { busy: true, sessions: [...(titles.length > 0 ? titles : ids), ...chat] };
  } catch {
    return { busy: chat.length > 0, sessions: chat };
  }
}
