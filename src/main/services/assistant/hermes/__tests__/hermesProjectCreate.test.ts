import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Encoded, RunStore } from 'durable-runs';
import { memoryStore } from 'durable-runs/memory';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectMountRecreateOptions } from '../../AssistantStackService';
import type {
  ProjectCreateProgressEvent,
  ProjectCreateStepStatus,
} from '../../../../../shared/types/projectCreate';

const recreate = vi.fn();
const h = vi.hoisted(() => ({ store: null as RunStore | null, events: [] as unknown[] }));

vi.mock('../../../runs/runJournal', () => ({ getRunJournal: () => h.store }));
vi.mock('../../stackLifecycle', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stackLifecycle')>()),
  getAssistantStackLifecycle: () => ({ phase: 'ready' }),
  onAssistantStackLifecycle: (): (() => void) => () => undefined,
}));
vi.mock('../../stackLocationScope', () => ({ stackLocationScope: () => 'local:/stack' }));
vi.mock('../../../windows', () => ({
  broadcast: (_channel: string, event: unknown) => h.events.push(event),
}));

vi.mock('../hermesGatewaySession', () => ({
  getHermesGatewaySession: () => ({
    ensureConnected: vi.fn().mockResolvedValue(undefined),
    setActiveProject: vi.fn().mockResolvedValue(undefined),
    listProjects: vi.fn().mockResolvedValue({ projects: [], activeId: null }),
  }),
}));

vi.mock('../../AssistantStackService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../AssistantStackService')>()),
  recreateHermesForProjectMounts: (options?: ProjectMountRecreateOptions) => recreate(options),
}));

vi.mock('../hermesProjectsOverlay', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../hermesProjectsOverlay')>()),
  writeHermesProjectsOverlay: vi.fn(),
  ensureProjectMountPoints: vi.fn(),
}));

vi.mock('../../coding/codingMounts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../coding/codingMounts')>()),
  persistFolderStackEnv: vi.fn(),
}));

let envRoot = '';
vi.mock('../../resolveAssistantRoot', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../resolveAssistantRoot')>()),
  resolveActiveAssistantRoot: () => envRoot,
}));

import {
  resetCodingRemountQueueForTests,
} from '../../coding/codingGrants';
import { getCodingGrantStates, resetCodingGrantStoreForTests } from '../../coding/codingGrantStore';
import { fakeCodingDeps, makeFolder, resetCodingDepsForTests } from '../../coding/__tests__/codingDeps';
import {
  createHostFolderHermesProject,
  getProjectCreateRuns,
  resetProjectCreateRunsForTests,
} from '../hermesProjects';
import {
  getActiveHermesProjectId,
  listStoredHermesProjects,
  resetHermesProjectsStoreForTests,
  setActiveHermesProjectId,
  upsertStoredHermesProject,
} from '../hermesProjectStore';
import { CODING_TASK_POLL_MS, PROJECT_CREATE, projectCreateDedupe } from '../projectCreateRunKind';
import { holdFolderRemounts, resetFolderRemountQueueForTests } from '../projectMountState';

let tmp: string;
let events: ProjectCreateProgressEvent[];

function dir(...parts: string[]): string {
  return makeFolder(tmp, ...parts);
}

/** The last state each step reached, in order. */
function finalSteps(): Record<string, ProjectCreateStepStatus> {
  const last = events.at(-1);
  return Object.fromEntries((last?.steps ?? []).map((step) => [step.id, step.status]));
}

/** Every status one step went through. */
function history(id: string): ProjectCreateStepStatus[] {
  const seen: ProjectCreateStepStatus[] = [];
  for (const event of events) {
    const status = event.steps.find((step) => step.id === id)?.status;
    if (status && seen.at(-1) !== status) seen.push(status);
  }
  return seen;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'project-create-')));
  envRoot = dir('stack');
  resetHermesProjectsStoreForTests();
  resetCodingGrantStoreForTests();
  resetCodingRemountQueueForTests();
  h.store = memoryStore();
  h.events = [];
  resetProjectCreateRunsForTests();
  resetFolderRemountQueueForTests();
  recreate.mockReset().mockImplementation(async (options?: ProjectMountRecreateOptions) => {
    options?.onHealthWait?.();
    return { success: true };
  });
  events = h.events as ProjectCreateProgressEvent[];
});

afterEach(() => {
  getProjectCreateRuns().suspendForQuit();
  vi.useRealTimers();
  resetCodingDepsForTests();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('creating a project from a folder with coding on', () => {
  it('mounts the folder and the coding agent in one restart', async () => {
    const calls = fakeCodingDeps({ home: tmp });
    const folder = dir('site');

    const result = await createHostFolderHermesProject({
      hostPath: folder,
      coding: true,
      runId: 'run-1',
    });

    expect(result.success).toBe(true);
    expect(result.codingError).toBeUndefined();
    expect(recreate).toHaveBeenCalledTimes(1);
    expect(recreate.mock.calls[0][0]).toMatchObject({ codingAgent: true });
    // The coding remount's own restart never ran.
    expect(calls.recreate).toBe(0);
    expect(listStoredHermesProjects()[0]).toMatchObject({ hostPath: folder, codingEnabled: true });
    expect(getCodingGrantStates()[folder]).toBe('ready');
    expect(calls.audit.map((entry) => [entry.tool, entry.decision])).toEqual([
      ['coding_grant', 'allowed'],
    ]);
    expect(events.every((event) => event.runId === 'run-1')).toBe(true);
    expect(finalSteps()).toEqual({ mount: 'done', health: 'done', check: 'done', open: 'done' });
    expect(history('mount')).toEqual(['pending', 'running', 'done']);
    expect(history('health')).toEqual(['pending', 'running', 'done']);
  });

  it('opens the project but reports a folder the coding agent cannot open', async () => {
    fakeCodingDeps({ home: tmp, overrides: { verify: async () => false } });
    const folder = dir('site');

    const result = await createHostFolderHermesProject({ hostPath: folder, coding: true, runId: 'r' });

    expect(result.success).toBe(true);
    expect(result.codingError).toMatch(/can’t open/);
    expect(getCodingGrantStates()[folder]).toBe('not-visible');
    await settle();
    expect(finalSteps()).toMatchObject({ check: 'error', open: 'done' });
    expect(events.at(-1)?.ended).toMatchObject({ success: true, codingError: expect.stringMatching(/can’t open/) });
  });

  it('skips restarting the coding agent when a granted folder already holds this one', async () => {
    const parent = dir('work');
    fakeCodingDeps({ home: tmp, overrides: { busy: async () => ({ busy: true, sessions: [] }) } });
    const { addCodingGrantRecord } = await import('../../coding/codingGrantStore');
    addCodingGrantRecord({ hostPath: parent, projectId: 'other', origin: 'add', createdByBoundary: false });

    const result = await createHostFolderHermesProject({
      hostPath: makeFolder(parent, 'site'),
      coding: true,
    });

    // A running task doesn't matter: nothing restarts the coding agent.
    expect(result.success).toBe(true);
    expect(recreate.mock.calls[0][0]).toMatchObject({ codingAgent: false });
  });

  it('refuses with the running task when the caller has not chosen what to do', async () => {
    const busy = { busy: true, sessions: ['Fix login'] };
    fakeCodingDeps({ home: tmp, overrides: { busy: async () => busy } });

    const result = await createHostFolderHermesProject({ hostPath: dir('site'), coding: true });

    expect(result.success).toBe(false);
    expect(result.codingBusy).toEqual(busy);
    expect(recreate).not.toHaveBeenCalled();
    expect(listStoredHermesProjects()).toEqual([]);
  });

  it('restarts at once when told to stop the running task', async () => {
    fakeCodingDeps({
      home: tmp,
      overrides: { busy: async () => ({ busy: true, sessions: [] }) },
    });

    const result = await createHostFolderHermesProject({
      hostPath: dir('site'),
      coding: true,
      whenCodingBusy: 'stop',
      runId: 'r',
    });

    expect(result.success).toBe(true);
    expect(recreate).toHaveBeenCalledTimes(1);
    expect(finalSteps()).not.toHaveProperty('task');
  });

  it('waits for the running task before restarting when told to wait', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    let busy = true;
    fakeCodingDeps({ home: tmp, overrides: { busy: async () => ({ busy, sessions: [] }) } });

    const pending = createHostFolderHermesProject({
      hostPath: dir('site'),
      coding: true,
      whenCodingBusy: 'wait',
      runId: 'r',
    });
    await settle();
    // The queue step shows once the wait is over and the mount takes its turn.
    expect(finalSteps()).toMatchObject({ task: 'waiting' });
    expect(finalSteps()).not.toHaveProperty('queue');
    await vi.advanceTimersByTimeAsync(CODING_TASK_POLL_MS);
    expect(recreate).not.toHaveBeenCalled();

    busy = false;
    await vi.advanceTimersByTimeAsync(CODING_TASK_POLL_MS);
    const result = await pending;

    expect(result.success).toBe(true);
    expect(recreate).toHaveBeenCalledTimes(1);
    expect(history('task')).toEqual(['pending', 'waiting', 'done']);
    expect(history('queue')).toEqual(['waiting', 'done']);
    expect(finalSteps()).toMatchObject({ task: 'done', queue: 'done', open: 'done' });
  });

  it('marks the restart failed, rolls back and audits the failed grant', async () => {
    const calls = fakeCodingDeps({ home: tmp });
    recreate.mockResolvedValue({ success: false, error: 'compose up failed' });

    const result = await createHostFolderHermesProject({ hostPath: dir('site'), coding: true, runId: 'r' });

    expect(result.success).toBe(false);
    expect(listStoredHermesProjects()).toEqual([]);
    expect(finalSteps()).toMatchObject({ mount: 'error', health: 'pending', check: 'pending' });
    expect(calls.audit.map((entry) => [entry.tool, entry.decision])).toEqual([
      ['coding_grant', 'error'],
    ]);
  });

  it('marks the health wait failed, not the restart, when the containers never answer', async () => {
    fakeCodingDeps({ home: tmp });
    recreate.mockImplementation(async (options?: ProjectMountRecreateOptions) => {
      options?.onHealthWait?.();
      return { success: false, error: 'Hermes did not answer' };
    });

    const result = await createHostFolderHermesProject({ hostPath: dir('site'), coding: true, runId: 'r' });

    expect(result).toMatchObject({ success: false, error: 'Hermes did not answer' });
    expect(finalSteps()).toMatchObject({ mount: 'done', health: 'error', check: 'pending' });
  });

  it('keeps the record, the grant and the live run when a quit breaks the restart', async () => {
    const calls = fakeCodingDeps({ home: tmp });
    setActiveHermesProjectId('before');
    let fail!: () => void;
    recreate.mockImplementation(
      (options?: ProjectMountRecreateOptions) =>
        new Promise((resolve) => {
          options?.onHealthWait?.();
          fail = () => resolve({ success: false, error: 'compose up failed' });
        })
    );

    let settled = false;
    void createHostFolderHermesProject({ hostPath: dir('site'), coding: true, runId: 'r' }).then(() => (settled = true));
    await settle();
    getProjectCreateRuns().suspendForQuit();
    // quit.ts stops the stack next, which fails the recreate under way.
    fail();
    await settle();

    expect(settled).toBe(false);
    expect(listStoredHermesProjects()).toHaveLength(1);
    expect(getActiveHermesProjectId()).not.toBe('before');
    expect(calls.audit).toEqual([]);
    const [row] = await h.store!.list({ live: true });
    expect(row?.status).toBe('running');
  });
});

describe('creating a project from a folder with coding off', () => {
  it('leaves the coding agent alone and has no check step', async () => {
    const calls = fakeCodingDeps({ home: tmp });

    const result = await createHostFolderHermesProject({ hostPath: dir('notes'), runId: 'r' });

    expect(result.success).toBe(true);
    expect(recreate.mock.calls[0][0]).toMatchObject({ codingAgent: false });
    expect(listStoredHermesProjects()[0].codingEnabled).toBeUndefined();
    expect(calls.audit).toEqual([]);
    expect(finalSteps()).toEqual({ mount: 'done', health: 'done', open: 'done' });
  });

  it('shows a queue step while another folder change holds the containers', async () => {
    fakeCodingDeps({ home: tmp });
    const release = await holdFolderRemounts();

    const pending = createHostFolderHermesProject({ hostPath: dir('notes'), runId: 'r' });
    await settle();
    expect(finalSteps()).toMatchObject({ queue: 'waiting', mount: 'pending' });

    release();
    expect((await pending).success).toBe(true);
    expect(history('queue')).toEqual(['waiting', 'done']);
  });

  it('creates without a run id and sends no progress event (the shared folder sheet)', async () => {
    fakeCodingDeps({ home: tmp });

    const result = await createHostFolderHermesProject({ hostPath: dir('notes') });
    await settle();

    expect(result.success).toBe(true);
    expect(result.project?.hostPath).toBe(path.join(tmp, 'notes'));
    expect(listStoredHermesProjects()).toHaveLength(1);
    expect(events).toEqual([]);
  });
});

describe('a create that fails or resumes', () => {
  const failRecreate = () => recreate.mockResolvedValue({ success: false, error: 'compose up failed' });

  it('puts the previous active project back after a failed mount', async () => {
    fakeCodingDeps({ home: tmp });
    setActiveHermesProjectId('before');
    failRecreate();

    const result = await createHostFolderHermesProject({ hostPath: dir('notes'), runId: 'r' });

    expect(result).toMatchObject({ success: false, error: 'compose up failed' });
    expect(listStoredHermesProjects()).toEqual([]);
    expect(getActiveHermesProjectId()).toBe('before');
  });

  it('leaves the active project alone when it is no longer this one', async () => {
    fakeCodingDeps({ home: tmp });
    setActiveHermesProjectId('before');
    recreate.mockImplementation(async () => {
      // The person picked another project while the recreate ran.
      setActiveHermesProjectId('picked-meanwhile');
      return { success: false, error: 'compose up failed' };
    });

    await createHostFolderHermesProject({ hostPath: dir('notes'), runId: 'r' });

    expect(listStoredHermesProjects()).toEqual([]);
    expect(getActiveHermesProjectId()).toBe('picked-meanwhile');
  });

  it('keeps a stored record’s slug when the mount runs again', async () => {
    fakeCodingDeps({ home: tmp });
    const folder = dir('notes');
    upsertStoredHermesProject({
      id: 'p-resumed',
      name: 'notes',
      hostPath: folder,
      containerPath: folder,
      slug: 'kept-slug',
      kind: 'host-folder',
      hermesProjectId: null,
      inference: { mode: 'inherit' },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const outcome = await getProjectCreateRuns().create({
      projectId: 'p-resumed',
      hostPath: folder,
      coding: false,
      codingAgent: false,
      previousActiveId: null,
    });

    expect(outcome).toEqual({ success: true, projectId: 'p-resumed' });
    expect(listStoredHermesProjects()).toHaveLength(1);
    expect(listStoredHermesProjects()[0].slug).toBe('kept-slug');
  });

  it('answers a second create of the same folder with the first one’s project', async () => {
    fakeCodingDeps({ home: tmp });
    const folder = dir('notes');
    const release = await holdFolderRemounts();

    const first = createHostFolderHermesProject({ hostPath: folder, runId: 'one' });
    await settle();
    const second = createHostFolderHermesProject({ hostPath: folder, runId: 'two' });
    await settle();
    release();
    const [a, b] = await Promise.all([first, second]);

    expect(a.success && b.success).toBe(true);
    expect(recreate).toHaveBeenCalledTimes(1);
    expect(listStoredHermesProjects()).toHaveLength(1);
    expect(b.project?.id).toBe(a.project?.id);
    expect(b.activeId).toBe(a.project?.id);
  });

  it('takes a cut-off create’s record out at launch and puts the active project back; a record already gone is a no-op', async () => {
    fakeCodingDeps({ home: tmp });
    const store = h.store!;
    await store.open();
    // Creates another stack location left cut off in `mount`: the launch gives them up and drops their records,
    // and nothing here resumes them.
    const leave = async (id: string, projectId: string, previousActiveId: string | null): Promise<void> => {
      const hostPath = path.join(tmp, projectId);
      const at = Date.now();
      await store.create({
        format: 1,
        id,
        kind: PROJECT_CREATE,
        version: 1,
        status: 'running',
        claim: 0,
        scope: 'projects:ssh:elsewhere',
        subjects: [projectId],
        dedupeKey: projectCreateDedupe(hostPath),
        input: { projectId, hostPath, coding: false, codingAgent: false, previousActiveId } as unknown as Encoded,
        createdAt: at,
        updatedAt: at,
      });
      await store.write(id, 0, {
        step: { key: 'mount', status: 'started', attempt: 1, checkpoints: [] as Encoded[], startedAt: at },
      });
    };
    const record = (id: string) => ({
      id,
      name: id,
      hostPath: path.join(tmp, id),
      containerPath: path.join(tmp, id),
      slug: id,
      kind: 'host-folder' as const,
      hermesProjectId: null as string | null,
      inference: { mode: 'inherit' as const },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    // `p-cut` was stored and active; `p-gone` has no record, and the person has chosen another project.
    upsertStoredHermesProject(record('p-cut'));
    upsertStoredHermesProject(record('p-other'));
    await leave('run-cut', 'p-cut', 'before');
    setActiveHermesProjectId('p-cut');

    getProjectCreateRuns().open();
    await (await holdFolderRemounts())();
    expect(listStoredHermesProjects().map((p) => p.id)).toEqual(['p-other']);
    expect(getActiveHermesProjectId()).toBe('before');

    await leave('run-gone', 'p-gone', 'older');
    setActiveHermesProjectId('chosen');
    resetProjectCreateRunsForTests();
    getProjectCreateRuns().open();
    await (await holdFolderRemounts())();
    expect(listStoredHermesProjects().map((p) => p.id)).toEqual(['p-other']);
    expect(getActiveHermesProjectId()).toBe('chosen');
  });
});
