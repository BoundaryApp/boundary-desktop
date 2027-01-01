import { beforeEach, describe, expect, it, vi } from 'vitest';
import { KANBAN_COMMENT_AUTHOR } from '../../../../../shared/types/hermesKanban';
import { resetKanbanFeedForTests } from '../hermesKanban';
import {
  commentOnTestTask,
  fileTestTask,
  othersThatCouldStart,
  removeTestTask,
} from '../kanbanTestTasks';

const BASE = 'http://127.0.0.1:9119';
const API = `${BASE}/api/plugins/kanban`;

interface Call {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
}

const calls: Call[] = [];
let answer: (call: Call) => { status?: number; body: unknown };

beforeEach(() => {
  calls.length = 0;
  answer = () => ({ body: {} });
  resetKanbanFeedForTests({
    login: async () => ({ cookieHeader: 'c=1', dashboardBaseUrl: BASE, cookies: [] }) as never,
    fetch: vi.fn(async (url: string, init: RequestInit) => {
      const call: Call = {
        method: init.method ?? 'GET',
        path: url.slice(API.length),
        body: init.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : null,
      };
      calls.push(call);
      const { status = 200, body } = answer(call);
      return new Response(JSON.stringify(body), { status });
    }) as never,
  });
});

const did = (): string[] => calls.map(({ method, path }) => `${method} ${path}`);

describe('fileTestTask', () => {
  const input = { title: 'Boundary test r1 A', body: 'words', key: 'boundary-test-r1-a', maxRuntimeS: 2700 };

  it('files a scratch task for the default assistant', async () => {
    answer = () => ({ body: { task: { id: 't_1' } } });
    await expect(fileTestTask(input)).resolves.toBe('t_1');
    expect(calls).toEqual([
      {
        method: 'POST',
        path: '/tasks',
        body: {
          title: 'Boundary test r1 A',
          body: 'words',
          assignee: 'default',
          workspace_kind: 'scratch',
          max_runtime_seconds: 2700,
          idempotency_key: 'boundary-test-r1-a',
        },
      },
    ]);
  });

  it('refuses an answer without a usable id', async () => {
    answer = () => ({ body: { task: null } });
    await expect(fileTestTask(input)).rejects.toThrow('no task id');
  });
});

describe('removeTestTask', () => {
  it('archives before it deletes', async () => {
    await expect(removeTestTask('t_1')).resolves.toBe('removed');
    expect(did()).toEqual(['PATCH /tasks/t_1', 'DELETE /tasks/t_1']);
    expect(calls[0].body).toEqual({ status: 'archived' });
  });

  it('a task that is already gone counts as gone', async () => {
    answer = () => ({ status: 404, body: { detail: 'not found' } });
    await expect(removeTestTask('t_1')).resolves.toBe('gone');
    expect(did()).toEqual(['PATCH /tasks/t_1']);
  });

  it('still deletes a task an earlier try archived', async () => {
    answer = ({ method }) => (method === 'PATCH' ? { status: 409, body: { detail: 'archived' } } : { body: {} });
    await expect(removeTestTask('t_1')).resolves.toBe('removed');
  });

  it('leaves a task it couldn’t archive, whose worker may still run', async () => {
    answer = () => ({ status: 500, body: {} });
    await expect(removeTestTask('t_1')).rejects.toThrow('500');
    expect(did()).toEqual(['PATCH /tasks/t_1']);
  });

  it('refuses an id that isn’t one', async () => {
    await expect(removeTestTask('../boards')).rejects.toThrow('id');
    expect(calls).toEqual([]);
  });
});

describe('othersThatCouldStart', () => {
  const boards = (...counts: Record<string, number>[]) => () => ({ body: { boards: counts.map((c) => ({ counts: c })) } });

  it.each(['triage', 'todo', 'scheduled', 'ready', 'running', 'review'])('counts a %s task on any board', async (status) => {
    answer = boards({}, { [status]: 1 });
    await expect(othersThatCouldStart({})).resolves.toBe(true);
  });

  it('counts every board but not blocked, done or archived tasks', async () => {
    answer = boards({ blocked: 4, done: 9 }, { archived: 3 });
    await expect(othersThatCouldStart({})).resolves.toBe(false);
  });

  it('leaves out the run’s own', async () => {
    answer = boards({ running: 1, ready: 1 });
    await expect(othersThatCouldStart({ running: 1, ready: 1 })).resolves.toBe(false);
    await expect(othersThatCouldStart({ running: 1 })).resolves.toBe(true);
    // A task of the run's that left a column can't hide another in a different one.
    await expect(othersThatCouldStart({ running: 2 })).resolves.toBe(true);
  });

  it('refuses an answer without counts, which would read as an empty board', async () => {
    answer = () => ({ body: { boards: [{ slug: 'default' }] } });
    await expect(othersThatCouldStart({})).rejects.toThrow('counts');
    answer = () => ({ body: {} });
    await expect(othersThatCouldStart({})).rejects.toThrow('counts');
  });
});

describe('commentOnTestTask', () => {
  it('comments as you do', async () => {
    await commentOnTestTask('t_1', 'words');
    expect(calls).toEqual([
      { method: 'POST', path: '/tasks/t_1/comments', body: { body: 'words', author: KANBAN_COMMENT_AUTHOR } },
    ]);
  });
});
