import { filledText } from '../../../../shared/utils/coerce';
import type { ToolPayload } from '../hermes/hermesToolReactions';
import { mcpToolObject } from './codingToolResult';
import { codingToolKind, taskEndState } from './codingTurnProgress';
import { claimTask, noteContinued } from './openCodeSessions';
import { holdTaskStops, stopOpenCodeTask, type StopTarget } from './openCodeTaskStop';

/**
 * Stops a stopped turn's coding tasks. Hermes only stops waiting for a task when its turn is
 * interrupted, and `opencode-mcp` runs the task on (Hermes v1.0.0, stack v0.3.26).
 *
 * A turn's tasks are the ones it started or continued and hasn't seen end. One it only waited on
 * was started by an earlier turn, which left it running on purpose, or by the chat this one was
 * branched from, so it goes on. In a room each member's reply is a turn of its own, so a stop
 * leaves a task that an earlier member's finished reply started.
 */

/**
 * How long a stopped turn's tool events are still read. Hermes gives a running tool three seconds
 * to answer an interrupt (`agent/tool_executor.py`), then ends the turn.
 */
export const LATE_EVENTS_MS = 15_000;

type Tool = Pick<ToolPayload, 'toolId' | 'name' | 'args' | 'result'>;
type TurnEvent = 'tool.start' | 'tool.complete' | 'message.complete';
/** Listens on the turn's own session, handing each event over as a tool's. */
export type ListenToTurn = (name: TurnEvent, handler: (tool: Tool) => void) => () => void;

interface OpenStart {
  prompt: string;
  since: number;
  continues: string | null;
  /** Answers the hold on stops of the task it continues. */
  answered: ((refused: boolean) => void) | null;
}

/** Closes the late window of a session's last stopped turn. */
const lateWindows = new Map<string, () => void>();

/** Call before a session's next turn is sent: its tool events aren't the stopped turn's. */
export function endLateCodingEvents(sessionId: string): void {
  lateWindows.get(sessionId)?.();
}

export class CodingTurnStop {
  /** Tasks this turn started or continued that still run, with the session of a continued one. */
  private readonly own = new Map<string, string | null>();
  /** Calls that start or continue a task and haven't answered. */
  private readonly starts = new Map<string, OpenStart>();
  private stopped = false;

  constructor(
    private readonly sessionId: string,
    private readonly stop: (target: StopTarget) => Promise<void> = stopOpenCodeTask
  ) {}

  toolStarted(tool: Tool): void {
    const kind = codingToolKind(tool.name);
    if (kind !== 'start_task' && kind !== 'continue_task') return;
    const prompt = filledText(tool.args?.prompt);
    const continues = kind === 'continue_task' ? filledText(tool.args?.task_id) : null;
    if (!prompt) return;
    // A stopped turn's own late call takes nothing over: it is stopped as well.
    const answered = continues && !this.stopped ? holdTaskStops(continues) : null;
    this.starts.set(tool.toolId, { prompt, since: Date.now(), continues, answered });
  }

  toolCompleted(tool: Tool, startArgs?: Record<string, unknown>): void {
    const kind = codingToolKind(tool.name);
    if (!kind) return;
    const result = mcpToolObject(tool.result);
    if (kind === 'start_task' || kind === 'continue_task') {
      const taskId = filledText(result?.task_id);
      const start = this.starts.get(tool.toolId);
      start?.answered?.(result?.ok === false);
      if (start) start.answered = null;
      // Refused. Any other answer without a task is Hermes giving up on the call.
      if (result?.ok === false) this.starts.delete(tool.toolId);
      if (result?.ok !== true || !taskId) return;
      this.starts.delete(tool.toolId);
      claimTask(taskId);
      const continues = kind === 'continue_task' ? (start?.continues ?? filledText(result.parent_task_id)) : null;
      if (continues) noteContinued(taskId, continues);
      const sessionId = filledText(result.session_id);
      if (this.stopped) void this.stop({ taskId, sessionId });
      else this.own.set(taskId, sessionId);
      return;
    }
    const taskId = filledText(result?.task_id) ?? filledText((tool.args ?? startArgs)?.task_id);
    if (taskId && result && taskEndState(result)) this.own.delete(taskId);
  }

  /**
   * The turn was stopped. Returns at once: the stopping goes on by itself. `listen` hears the
   * turn's last events, since a call that starts a task can answer after the stop.
   */
  turnStopped(listen: ListenToTurn): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const [taskId, sessionId] of this.own) void this.stop({ taskId, sessionId });
    this.own.clear();

    const close = (): void => {
      if (lateWindows.get(this.sessionId) !== close) return;
      lateWindows.delete(this.sessionId);
      clearTimeout(timer);
      for (const off of offs) off();
      for (const { prompt, since, continues } of this.starts.values()) void this.stop({ prompt, since, continues });
      this.starts.clear();
    };
    endLateCodingEvents(this.sessionId);
    lateWindows.set(this.sessionId, close);
    const timer = setTimeout(close, LATE_EVENTS_MS);
    const offs = [
      listen('tool.start', (tool) => this.toolStarted(tool)),
      listen('tool.complete', (tool) => this.toolCompleted(tool)),
      listen('message.complete', close),
    ];
  }
}
