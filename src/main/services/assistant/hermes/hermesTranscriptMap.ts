import { turnCrossings, type TurnToolCall } from '../../../../shared/boundaryCrossings';
import { filedTaskOf } from '../../../../shared/hermesKanbanFiled';
import { proposalOf, type ProposedPlan } from '../../../../shared/stepPlans';
import { uniquePreserveOrder, writtenPathsOf } from '../../../../shared/hermesToolPaths';
import { toUnixSeconds } from '../../../../shared/messageTime';
import type { HermesChatMessage, HermesHistoryWindow } from '../../../../shared/types/hermesChat';
import type { KanbanFiledTask } from '../../../../shared/types/hermesKanban';
import { finiteNumber } from '../../../../shared/utils/coerce';

/** A transcript row as `session.resume` and `session.history` send it. */
export type TranscriptRow = {
  role?: string;
  text?: string | null;
  content?: string | null;
  timestamp?: number | null;
  row_id?: number | null;
  /** Tool rows: the tool name and its full args. */
  name?: string | null;
  args?: Record<string, unknown> | null;
  /** Tool rows: the call's id, the `tool_id` its live events carried. */
  tool_call_id?: string | null;
  /**
   * `kanban_create` rows that filed a task: `{task_id}` (stack v0.3.19, CR 0005 R3,
   * `tui_gateway/history_task_ids.py`). No other tool row has it.
   */
  result?: { task_id?: unknown } | null;
  /** `hidden` rows are off-screen sends (Continue) that no client renders. */
  display_kind?: string | null;
  /** `interrupted` marks the last row of a reply that was cut off. */
  display_metadata?: { interrupted?: unknown } | null;
};

/**
 * Gateway transcript rows → chat messages, keeping the stored time and durable row id.
 * Tool rows are not messages, but the files their write tools touched are attached to
 * the turn's next assistant reply (the Files line under a reply, spec Phase 4), and so are
 * the kanban tasks it filed (task cards, docs/kanban-activity-ux-study Phase 2) and the plans it
 * proposed (plan cards, ADR 0086). What the turn's
 * tools sent past the inside goes on the turn's last reply (boundary zones decision 7).
 */
export function mapTranscriptMessages(messages: TranscriptRow[]): HermesChatMessage[] {
  // Tools a turn ran, counted over the whole turn: an assistant row's own tool calls are
  // stored after its text, and one turn can hold several assistant rows.
  const toolsInTurn: number[] = [0];
  let turn = 0;
  const turnOf = messages.map((m) => {
    if (m.role === 'user') {
      turn += 1;
      toolsInTurn[turn] = 0;
    } else if (m.role === 'tool') {
      toolsInTurn[turn] += 1;
    }
    return turn;
  });

  let pendingFiles: string[] = [];
  let pendingTasks: KanbanFiledTask[] = [];
  // Tasks filed after a turn's last reply text go on that reply rather than being lost.
  let turnReply: HermesChatMessage | null = null;
  let turnUser: HermesChatMessage | null = null;
  let turnPlans: ProposedPlan[] = [];
  let turnCalls: TurnToolCall[] = [];
  const settleTasks = () => {
    if (pendingTasks.length > 0 && turnReply) {
      turnReply.tasksFiled = [...(turnReply.tasksFiled ?? []), ...pendingTasks];
    }
    pendingTasks = [];
    // A small model can end its turn on the call, with no reply to hang the card on. An added empty
    // reply would throw off the counts that tie a room's replies to its posts.
    const planHolder = turnReply ?? turnUser;
    if (turnPlans.length > 0 && planHolder) planHolder.plansProposed = turnPlans;
    turnPlans = [];
    const crossings = turnCrossings(turnCalls);
    if (crossings.length > 0 && turnReply) turnReply.crossings = crossings;
    turnCalls = [];
  };
  const mapped = messages
    .map((m, index) => {
      if (m.role === 'tool') {
        if (m.name) turnCalls.push({ name: m.name, args: m.args });
        pendingFiles.push(...writtenPathsOf(m.name, m.args));
        const proposal = m.tool_call_id ? proposalOf(m.name, m.args) : null;
        if (m.tool_call_id && proposal) turnPlans.push({ callId: m.tool_call_id, proposal });
        const filed = filedTaskOf(m.name, m.args);
        if (filed) {
          const taskId = m.result?.task_id;
          if (typeof taskId === 'string' && taskId) filed.taskId = taskId;
          pendingTasks.push(filed);
        }
        return null;
      }
      if (m.display_kind === 'hidden') return null;
      if (m.role === 'user') {
        pendingFiles = [];
        settleTasks();
        turnReply = null;
        turnUser = null;
      }
      const role =
        m.role === 'assistant' || m.role === 'system' || m.role === 'user'
          ? m.role
          : null;
      const content =
        typeof m.text === 'string'
          ? m.text
          : typeof m.content === 'string'
            ? m.content
            : '';
      if (!role || !content) return null;
      const out: HermesChatMessage = { role, content };
      if (role === 'assistant' && pendingFiles.length > 0) {
        out.files = uniquePreserveOrder(pendingFiles);
        pendingFiles = [];
      }
      if (role === 'assistant' && pendingTasks.length > 0) {
        out.tasksFiled = pendingTasks;
        pendingTasks = [];
      }
      if (role === 'assistant') {
        out.toolCount = toolsInTurn[turnOf[index]];
        turnReply = out;
      }
      if (role === 'user') turnUser = out;
      const timestamp = toUnixSeconds(m.timestamp);
      if (timestamp != null) out.timestamp = timestamp;
      if (typeof m.row_id === 'number' && Number.isFinite(m.row_id)) out.rowId = m.row_id;
      return out;
    })
    .filter((m): m is HermesChatMessage => m != null);
  settleTasks();
  return mapped;
}

/** The stack's history cut fields (CR 0002 R2), as reported. */
export function mapHistoryWindow(result: {
  history_budget?: number | null;
  history_tokens?: number | null;
  history_first_row_id?: number | null;
  history_summarised?: boolean | null;
}): HermesHistoryWindow {
  return {
    budget: finiteNumber(result.history_budget),
    tokens: finiteNumber(result.history_tokens),
    firstRowId: finiteNumber(result.history_first_row_id),
    summarised: result.history_summarised === true,
  };
}
