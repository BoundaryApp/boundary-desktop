import type { CodingProgressEvent, CodingProgressState } from '../../../../shared/types/codingProgress';
import { filledText } from '../../../../shared/utils/coerce';
import { persistDebugLog } from '../../../persistDebugLog';
import type { ToolPayload } from '../hermes/hermesToolReactions';
import { mcpToolObject } from './codingToolResult';
import { watchOpenCodeTask, type WatchedTask } from './openCodeTaskWatch';

/**
 * The coding tasks of one chat turn. A task is followed from the call that starts it until a
 * tool result says it is over or the turn ends. OpenCode's session going idle isn't the end: it
 * also idles while subagents run, and `opencode-mcp` decides.
 */

const CODING_TOOL =
  /(?:^|[^a-z])coding_(start_task|continue_task|wait_for_task|get_task_status|get_task_result)$/i;

/** Which of `opencode-mcp`'s task tools this is, or null for any other tool. */
export function codingToolKind(name: string): string | null {
  return CODING_TOOL.exec(name)?.[1].toLowerCase() ?? null;
}

export const PROGRESS_EVERY_MS = 500;

type Tool = Pick<ToolPayload, 'toolId' | 'name' | 'args' | 'result' | 'durationSec'>;

interface FollowedTask {
  toolId: string;
  latest: WatchedTask | null;
  stop: () => void;
  timer: ReturnType<typeof setTimeout> | null;
  sentAt: number;
  ended: boolean;
}

/** How a finished task went, from `opencode-mcp`'s `status` and `outcome`; null while it runs. */
export function taskEndState(result: Record<string, unknown>): CodingProgressState | null {
  // `opencode-mcp` keeps its tasks in memory, so one it no longer knows was cut off.
  if (result.ok === false && String(result.error ?? '').startsWith('unknown task_id')) return 'stopped';
  if (result.status === 'failed') return 'failed';
  if (result.status !== 'completed') return null;
  if (result.outcome === 'interrupted') return 'stopped';
  return result.outcome === 'failed' || result.outcome === 'timed_out' ? 'failed' : 'done';
}

/** Why a start or continue gave no task, as a fixed word: the result's own text can hold a path. */
function refusedReason(result: Record<string, unknown> | null): string {
  if (!result) return 'unreadable';
  if (result.needs_access === true) return 'needs-access';
  return result.outcome_uncertain === true ? 'outcome-uncertain' : 'error';
}

export class CodingTurnProgress {
  private readonly tasks = new Map<string, FollowedTask>();

  constructor(
    private readonly turn: { requestId: string; sessionId: string },
    private readonly send: (event: CodingProgressEvent) => void,
    private readonly watch: typeof watchOpenCodeTask = watchOpenCodeTask
  ) {}

  toolStarted(tool: Tool): void {
    const kind = codingToolKind(tool.name);
    // A continued task gets an id of its own, in the result.
    const taskId = kind && kind !== 'continue_task' ? filledText(tool.args?.task_id) : null;
    if (!taskId) return;
    const task = this.tasks.get(taskId);
    if (task) {
      task.toolId = tool.toolId;
      if (!task.ended) this.push(taskId, task);
    } else if (kind === 'wait_for_task') {
      this.follow(taskId, tool.toolId, null, null);
    }
  }

  toolCompleted(tool: Tool, startArgs?: Record<string, unknown>): void {
    const kind = codingToolKind(tool.name);
    if (!kind) return;
    const result = mcpToolObject(tool.result);
    const starts = kind === 'start_task' || kind === 'continue_task';
    if (starts && (result?.ok !== true || !filledText(result.task_id))) {
      persistDebugLog('coding', 'coding start refused', { kind, reason: refusedReason(result) });
      return;
    }
    if (!result) return;
    if (starts) {
      const taskId = filledText(result.task_id);
      if (result.ok === true && taskId && !this.tasks.has(taskId)) {
        this.follow(taskId, tool.toolId, filledText(result.session_id), Date.now());
      }
      return;
    }
    const taskId = filledText(result.task_id) ?? filledText((tool.args ?? startArgs)?.task_id);
    const task = taskId ? this.tasks.get(taskId) : undefined;
    if (!taskId || !task || task.ended) return;
    const state = taskEndState(result);
    if (state) this.end(taskId, task, state);
  }

  /** The turn is over: nothing is followed after it. */
  turnEnded(): void {
    for (const task of this.tasks.values()) {
      if (task.timer) clearTimeout(task.timer);
      task.stop();
    }
    this.tasks.clear();
  }

  private follow(taskId: string, toolId: string, openCodeSessionId: string | null, startedAt: number | null): void {
    const task: FollowedTask = { toolId, latest: null, stop: () => undefined, timer: null, sentAt: 0, ended: false };
    this.tasks.set(taskId, task);
    task.stop = this.watch({
      taskId,
      openCodeSessionId,
      startedAt,
      onChange: (latest) => {
        if (task.ended || this.tasks.get(taskId) !== task) return;
        task.latest = latest;
        this.push(taskId, task);
      },
    });
  }

  /** Sends the task's newest state, at most once per interval; the last one always goes. */
  private push(taskId: string, task: FollowedTask): void {
    if (task.timer) return;
    const wait = task.sentAt + PROGRESS_EVERY_MS - Date.now();
    if (wait <= 0) {
      this.emit(taskId, task);
      return;
    }
    task.timer = setTimeout(() => {
      task.timer = null;
      this.emit(taskId, task);
    }, wait);
  }

  private end(taskId: string, task: FollowedTask, state: CodingProgressState): void {
    task.ended = true;
    if (task.timer) clearTimeout(task.timer);
    task.timer = null;
    task.stop();
    persistDebugLog('coding', 'coding task ended', { taskId, state, followed: task.latest !== null });
    this.emit(taskId, task, { state, endedAt: Date.now() });
  }

  private emit(
    taskId: string,
    task: FollowedTask,
    ended?: { state: CodingProgressState; endedAt: number }
  ): void {
    if (!task.latest) return;
    task.sentAt = Date.now();
    this.send({ ...this.turn, taskId, toolId: task.toolId, ...task.latest, ...ended });
  }
}
