/**
 * The stand-in as the worker of a board task. A task's body directs it with `[[rc:task-hold]]` or
 * `[[rc:task-ask]]` and names itself with a prompt tag:
 *
 * - `task-hold`: heartbeats with slow text between, until someone stops it. A note tagged
 *   `task-note` is acknowledged once, with a heartbeat that says so.
 * - `task-ask`: holds the same way until `cueEchoTask`, then blocks on a fixed question. Its next
 *   run finishes the task once a reply tagged `task-reply` is in its context.
 *
 * A note becomes the newest user message, so the tags come from the whole history. Both kinds
 * complete after `HOLD_LIMIT_MS`, so a run nobody finished doesn't keep a worker.
 */
export const ECHO_TASK = {
  hold: 'task-hold',
  ask: 'task-ask',
  note: 'task-note',
  reply: 'task-reply',
  ack: 'Test note received',
  question: 'Test question?',
  summary: 'Test task finished.',
} as const;

export const HOLD_LIMIT_MS = 20 * 60_000;

export interface EchoTaskCall {
  tool: 'kanban_heartbeat' | 'kanban_block' | 'kanban_complete';
  args: Record<string, unknown>;
  /** Slow text comes before the call. */
  hold: boolean;
}

interface TaskState {
  /** When its first request came. */
  since: number;
  acked: boolean;
  /** `blocked` until the reply comes; `done` for good. */
  ended: 'no' | 'blocked' | 'done';
}

const tasks = new Map<string, TaskState>();
const cued = new Set<string>();

/** Lets the asking task with this prompt tag block at its next request. */
export function cueEchoTask(prompt: string): void {
  cued.add(prompt);
}

/** The call a worker's request gets; null when it isn't a test task's or the task has ended. */
export function taskCallOf(turn: { prompt: string | null; tags: ReadonlySet<string>; now: number }): EchoTaskCall | null {
  const { prompt, tags, now } = turn;
  const asks = tags.has(ECHO_TASK.ask);
  if (!prompt || (!asks && !tags.has(ECHO_TASK.hold))) return null;
  const state = tasks.get(prompt) ?? { since: now, acked: false, ended: 'no' };
  tasks.set(prompt, state);

  if (state.ended === 'done') return null;
  if (state.ended === 'blocked' && !tags.has(ECHO_TASK.reply)) return null;
  if (state.ended === 'blocked' || now - state.since >= HOLD_LIMIT_MS) {
    state.ended = 'done';
    return { tool: 'kanban_complete', args: { summary: ECHO_TASK.summary }, hold: false };
  }
  if (asks && cued.has(prompt)) {
    state.ended = 'blocked';
    return { tool: 'kanban_block', args: { reason: ECHO_TASK.question, kind: 'needs_input' }, hold: false };
  }
  if (tags.has(ECHO_TASK.note) && !state.acked) {
    state.acked = true;
    return { tool: 'kanban_heartbeat', args: { note: ECHO_TASK.ack }, hold: false };
  }
  return { tool: 'kanban_heartbeat', args: {}, hold: true };
}

export function resetEchoTasksForTests(): void {
  tasks.clear();
  cued.clear();
}
