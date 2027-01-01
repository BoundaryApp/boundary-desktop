/**
 * Board tasks that a test run files for itself. Every write names an id this module returned, or
 * one a caller kept from it; the test driver refuses any other before it gets here.
 */
import { KANBAN_COMMENT_AUTHOR } from '../../../../shared/types/hermesKanban';
import { finiteNumber } from '../../../../shared/utils/coerce';
import { isRecord, recordOf } from '../../../../shared/utils/isRecord';
import { kanbanApi, KanbanHttpError, validTaskId } from './hermesKanban';

export interface TestTaskInput {
  title: string;
  body: string;
  /** Filing again with the same key answers the task the first call made. */
  key: string;
  maxRuntimeS: number;
}

/** The columns whose tasks the dispatcher starts, promotes or has a model split. */
const COULD_START = ['triage', 'todo', 'scheduled', 'ready', 'running', 'review'] as const;

function pathOf(id: string): string {
  if (!validTaskId(id)) throw new Error('That is not a task id.');
  return `/tasks/${encodeURIComponent(id)}`;
}

const answered = (error: unknown, status: number): boolean => error instanceof KanbanHttpError && error.status === status;

/** Files a scratch task for the default assistant and answers its id. */
export async function fileTestTask({ title, body, key, maxRuntimeS }: TestTaskInput): Promise<string> {
  const { task } = await kanbanApi('/tasks', {
    method: 'POST',
    body: {
      title,
      body,
      assignee: 'default',
      workspace_kind: 'scratch',
      max_runtime_seconds: maxRuntimeS,
      idempotency_key: key,
    },
  });
  const { id } = recordOf(task);
  if (!validTaskId(id)) throw new Error('The board answered with no task id.');
  return id;
}

/** Archives the task, which ends its worker, then deletes it. A task it can't archive is left whole. */
export async function removeTestTask(id: string): Promise<'removed' | 'gone'> {
  const path = pathOf(id);
  try {
    await kanbanApi(path, { method: 'PATCH', body: { status: 'archived' } });
  } catch (error) {
    if (answered(error, 404)) return 'gone';
    // The board refuses to archive an archived task, as one an earlier try got that far with is.
    if (!answered(error, 409)) throw error;
  }
  try {
    await kanbanApi(path, { method: 'DELETE', body: {} });
  } catch (error) {
    if (answered(error, 404)) return 'gone';
    throw error;
  }
  return 'removed';
}

/** Comments on the task as its page does, without quieting its notifications. */
export async function commentOnTestTask(id: string, body: string): Promise<void> {
  await kanbanApi(`${pathOf(id)}/comments`, { method: 'POST', body: { body, author: KANBAN_COMMENT_AUTHOR } });
}

/**
 * Whether a task on any board, less the run's `own` per status, could start or is running. Only
 * the counts are read. An answer without them throws, since it would read as an empty board.
 */
export async function othersThatCouldStart(own: Readonly<Record<string, number>>): Promise<boolean> {
  const { boards } = await kanbanApi('/boards');
  if (!Array.isArray(boards)) throw new Error('The board answered without counts.');
  const counts = boards.map((board: unknown) => {
    const { counts: perStatus } = recordOf(board);
    if (!isRecord(perStatus)) throw new Error('The board answered without counts.');
    return perStatus;
  });
  return COULD_START.some(
    (status) => counts.reduce((sum, board) => sum + (finiteNumber(board[status]) ?? 0), 0) > (own[status] ?? 0)
  );
}
