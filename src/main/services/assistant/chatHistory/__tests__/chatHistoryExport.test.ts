import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ChatHistoryState } from '../../../../../shared/types/chatHistory';
import { createFakeStackFiles } from '../../../stackHost/fakeStackFiles';
import { SCRIPT_CANCELLED } from '../../../stackHost/localScript';
import type { RunScriptOptions } from '../../../stackHost/types';
import type { HermesAgentsStoreShape } from '../../hermes/hermesAgentStore';
import type { WritingVoiceRecord } from '../../../../../shared/types/writingVoices';
import type { BoundaryHistoryFile } from '../boundaryHistory';
import {
  createChatHistoryMover,
  exportFolderName,
  VOICE_FOLDER_MISSING,
  type ChatHistoryDeps,
  type ChatHistoryMover,
} from '../chatHistoryExport';
import { restoreVoiceFolder } from '../voiceFolders';

// The mover against a fake `sessions.sh` that writes what the real export writes (one
// `<profile>.jsonl` and `manifest.json`) and prints its v0.3.16 lines, into a real temp folder,
// and for import prints the v0.3.17 lines (scripts/sessions.sh and sessions_move.py at the tag).

const STORE: HermesAgentsStoreShape = {
  agents: [
    { slug: 'assistant', displayName: 'Marlow', handle: 'Marlow', role: '', builtIn: true, createdAt: 'c' },
    { slug: 'coder', displayName: 'Coder', handle: 'Coder', role: '', builtIn: false, createdAt: 'c' },
  ],
  standingDmByAgent: { coder: 's-dm' },
  sessionMeta: { 's-dm': { agentSlug: 'coder' } },
  channels: [],
  lastOpened: null,
  sessionSpeakers: {},
  channelPosts: {},
  sessionInferenceMarks: {},
  sessionWritingVoiceMarks: {},
  sessionProjectMarks: {},
  replyEndings: {},
  replyWritingVoices: {},
  promptWritingVoices: {},
  noReplies: {},
  mentionsSeenAt: null,
};

let parent: string;
let states: ChatHistoryState[];
let logs: Array<[string, Record<string, unknown>]>;
let refreshes: number;
/** The target's agent store, written by reapply. */
let store: HermesAgentsStoreShape;
let created: string[];

beforeEach(() => {
  parent = fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-history-'));
  states = [];
  logs = [];
  refreshes = 0;
  store = structuredClone(STORE);
  created = [];
});
afterEach(() => fs.rmSync(parent, { recursive: true, force: true }));

type Script = (dest: string, options: RunScriptOptions) => Promise<number>;

const exportScript: Script = async (dest, options) => {
  fs.writeFileSync(path.join(dest, 'default.jsonl'), '{"id":"s-1"}\n', { mode: 0o600 });
  options.onStdout('{"phase":"profile","profile":"default","sessions":1,"messages":2}');
  fs.writeFileSync(path.join(dest, 'coder.jsonl'), '{"id":"s-dm"}\n', { mode: 0o600 });
  options.onStdout('{"phase":"profile","profile":"coder","sessions":1,"messages":3}');
  fs.writeFileSync(path.join(dest, 'manifest.json'), '{"format":"assistant-sessions/1"}\n');
  options.onStdout(JSON.stringify({ phase: 'done', action: 'export', dest, sessions: 2, messages: 5 }));
  return 0;
};

/** The path Import and Import again take: review the folder, then import it. */
async function importFolder(m: ChatHistoryMover, folder: string, createAgents: string[] = []): Promise<boolean> {
  if (!(await m.review(folder))) return false;
  return m.importReviewed(createAgents);
}

function mover(script: Script, overrides: Partial<ChatHistoryDeps> = {}) {
  const files = createFakeStackFiles({ 'data:hermes/SOUL.md': '# Marlow\n', 'data:hermes/profiles/coder/SOUL.md': '# Coder\n' });
  return createChatHistoryMover({
    commands: () => ({
      scriptEnv: async () => ({}),
      runScript: (_script, args, options) => script(args[2], options),
    }),
    files: () => files,
    readStore: () => structuredClone(store),
    writeStore: (patch) => {
      store = { ...store, ...structuredClone(patch) };
    },
    addWritingVoice: () => undefined,
    listProfiles: async () => ['coder'],
    createAgent: async (agent) => {
      created.push(agent.slug);
      store.agents.push({ slug: agent.slug, displayName: agent.displayName, handle: agent.handle, role: agent.role, builtIn: false, createdAt: agent.createdAt });
      return { kind: 'created' };
    },
    listProjects: () => [],
    listWritingVoices: () => [],
    profileLabel: (p) => (p === 'default' ? 'Marlow' : p === 'coder' ? 'Coder' : null),
    appVersion: () => '1.2.3',
    source: () => ({ stack: 'local' }),
    unavailable: () => null,
    now: () => new Date(2026, 10, 20, 9, 30),
    log: (message, data) => logs.push([message, data]),
    onChange: (state) => states.push(state),
    onImported: () => (refreshes += 1),
    ...overrides,
  });
}

describe('chat history export', () => {
  it('names the folder by local date', () => {
    expect(exportFolderName(new Date(2026, 0, 5, 23, 59))).toBe('Boundary history 2026-01-05');
  });

  it('exports into a new folder and writes boundary.json beside the stack’s files', async () => {
    const m = mover(exportScript);
    expect(await m.exportTo(parent)).toBe(true);
    const folder = path.join(parent, 'Boundary history 2026-11-20');
    expect(fs.readdirSync(folder).sort()).toEqual(['boundary.json', 'coder.jsonl', 'default.jsonl', 'manifest.json']);
    expect(fs.statSync(folder).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(folder, 'boundary.json')).mode & 0o777).toBe(0o600);
    const history = JSON.parse(fs.readFileSync(path.join(folder, 'boundary.json'), 'utf8'));
    expect(history).toMatchObject({ format: 'boundary-history/1', appVersion: '1.2.3', source: { stack: 'local' } });
    expect(history.agents.map((a: { slug: string; soul: string }) => [a.slug, a.soul])).toEqual([
      ['assistant', '# Marlow\n'],
      ['coder', '# Coder\n'],
    ]);
    expect(history.sessions['s-dm']).toEqual({ profile: 'coder', meta: { agentSlug: 'coder' } });

    expect(states.at(-1)).toEqual({
      phase: 'exported',
      folder,
      sessions: 2,
      messages: 5,
      profiles: [
        { profile: 'default', label: 'Marlow', sessions: 1, messages: 2 },
        { profile: 'coder', label: 'Coder', sessions: 1, messages: 3 },
      ],
    });
    // Progress came per profile line.
    expect(states.filter((s) => s.phase === 'exporting').map((s) => (s.phase === 'exporting' ? s.profiles.length : -1))).toEqual([0, 1, 2]);
  });

  it('logs counts and profile names, never the folder or content', async () => {
    await mover(exportScript).exportTo(parent);
    const text = JSON.stringify(logs);
    expect(logs.map(([message]) => message)).toEqual(['export started', 'export profile', 'export profile', 'export done']);
    expect(text).not.toContain(parent);
    expect(text).not.toContain('# Marlow');
  });

  it('adds a number when the day’s folder already exists, and never writes into it', async () => {
    fs.mkdirSync(path.join(parent, 'Boundary history 2026-11-20'));
    await mover(exportScript).exportTo(parent);
    expect(fs.readdirSync(path.join(parent, 'Boundary history 2026-11-20'))).toEqual([]);
    expect(fs.existsSync(path.join(parent, 'Boundary history 2026-11-20 2', 'boundary.json'))).toBe(true);
  });

  it('runs one export at a time, and Cancel deletes the folder it made', async () => {
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    const m = mover(async (dest, options) => {
      fs.writeFileSync(path.join(dest, 'default.jsonl'), 'partial');
      options.onStdout('{"phase":"profile","profile":"default","sessions":1,"messages":2}');
      started();
      await new Promise<void>((resolve) => options.signal?.addEventListener('abort', () => resolve()));
      return SCRIPT_CANCELLED;
    });
    const first = m.exportTo(parent);
    await running;
    expect(await m.exportTo(parent)).toBe(false);
    expect(m.cancel()).toBe(true);
    expect(states.at(-1)).toMatchObject({ phase: 'exporting', cancelling: true });
    await first;
    expect(states.at(-1)).toEqual({ phase: 'cancelled', action: 'export' });
    expect(fs.readdirSync(parent)).toEqual([]);
    expect(m.cancel()).toBe(false);
  });

  it('deletes the folder and names the error when the export fails', async () => {
    const m = mover(async (_dest, options) => {
      options.onStdout('{"phase":"error","error":"hermes_not_running","step":"profiles","message":"could not run python in the hermes service; start the stack with make up","logTail":[]}');
      return 1;
    });
    await m.exportTo(parent);
    expect(fs.readdirSync(parent)).toEqual([]);
    expect(states.at(-1)).toEqual({ phase: 'failed', error: expect.stringMatching(/agent isn’t running/) });
    expect(logs.at(-1)).toEqual(['export failed', { error: 'hermes_not_running' }]);
  });

  it('refuses on a stack host that can’t move history', async () => {
    const m = mover(exportScript, { unavailable: () => 'remote' });
    expect(await m.exportTo(parent)).toBe(false);
    expect(m.status()).toEqual({ state: { phase: 'idle' }, unavailable: 'remote' });
    expect(fs.readdirSync(parent)).toEqual([]);
  });
});

const IMPORT_DEFAULT = JSON.stringify({
  phase: 'profile',
  profile: 'default',
  sessions: 4,
  imported: 2,
  skipped: 1,
  detached: 0,
  renamed: 1,
  refused: 0,
  too_large: 0,
  invalid: 0,
  failed: 1,
  imported_ids: ['s-1', 's-2'],
  skipped_ids: ['s-3'],
  refused_ids: [],
  too_large_ids: [],
  invalid_ids: [],
  failed_ids: ['s-4'],
  renamed_ids: ['s-2'],
});
const IMPORT_MISSING = '{"phase":"profile","profile":"writer","sessions":2,"status":"profile_missing"}';
const IMPORT_DONE =
  '{"phase":"done","action":"import","imported":2,"skipped":1,"detached":0,"renamed":1,"refused":0,"too_large":0,"invalid":0,"failed":1,"profile_missing":["writer"]}';

const importScript: Script = async (_from, options) => {
  options.onStdout(IMPORT_DEFAULT);
  options.onStdout(IMPORT_MISSING);
  options.onStdout(IMPORT_DONE);
  return 1;
};

function exportFolder(manifest: unknown = { format: 'assistant-sessions/1', profiles: [{ name: 'default', sessions: 4 }, { name: 'writer', sessions: 2 }] }): string {
  const folder = path.join(parent, 'Boundary history 2026-11-20');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'manifest.json'), JSON.stringify(manifest));
  return folder;
}

describe('chat history import', () => {
  it('runs the stack’s import on the folder and shows per-profile counts, failed > 0 included', async () => {
    const folder = exportFolder();
    let seenFrom = '';
    const m = mover(async (from, options) => {
      seenFrom = from;
      return importScript(from, options);
    });
    expect(await importFolder(m, folder)).toBe(true);
    expect(seenFrom).toBe(folder);
    const zero = { imported: 0, skipped: 0, renamed: 0, refused: 0, tooLarge: 0, invalid: 0, failed: 0 };
    expect(states.at(-1)).toEqual({
      phase: 'imported',
      folder,
      olderStack: false,
      agentsCreated: [],
      agentsNotCreated: [],
      reapplied: null,
      profiles: [
        { profile: 'default', label: 'Marlow', sessions: 4, missing: false, ...zero, imported: 2, skipped: 1, renamed: 1, failed: 1 },
        { profile: 'writer', label: null, sessions: 2, missing: true, ...zero },
      ],
    });
    expect(states.filter((s) => s.phase === 'importing').map((s) => (s.phase === 'importing' ? s.profiles.length : -1))).toEqual([0, 1, 2]);
    // The chat list is fetched again once the stack has written.
    expect(refreshes).toBe(1);
    // The folder is never changed by an import.
    expect(fs.readdirSync(folder)).toEqual(['manifest.json']);
  });

  it('logs counts and session ids, never the folder', async () => {
    const folder = exportFolder();
    await importFolder(mover(importScript), folder);
    expect(logs.map(([message]) => message)).toEqual(['import review', 'import started', 'import profile', 'import profile', 'import done']);
    expect(logs[2][1]).toMatchObject({ profile: 'default', imported: 2, renamed: 1, failed: 1, failedIds: ['s-4'] });
    expect(JSON.stringify(logs)).not.toContain(parent);
  });

  it('refuses a folder without a sessions manifest, without running the script', async () => {
    let ran = false;
    const m = mover(async () => {
      ran = true;
      return 0;
    });
    const folder = exportFolder({ format: 'something-else/1', profiles: [] });
    await importFolder(m, folder);
    await importFolder(m, parent);
    expect(ran).toBe(false);
    expect(states.at(-1)).toEqual({ phase: 'failed', error: expect.stringMatching(/isn’t a chat history export/) });
    expect(refreshes).toBe(0);
  });

  it('flags an older stack whose lines lack the id lists', async () => {
    const folder = exportFolder();
    await importFolder(mover(async (_from, options) => {
      options.onStdout(
        '{"phase":"profile","profile":"default","sessions":2,"imported":0,"skipped":0,"detached":0,"refused":0,"too_large":0,"invalid":0,"failed":2,"refused_ids":[],"too_large_ids":[],"invalid_ids":[],"failed_ids":["a","b"]}'
      );
      options.onStdout('{"phase":"done","action":"import","imported":0,"failed":2,"profile_missing":[]}');
      return 1;
    }), folder);
    expect(states.at(-1)).toMatchObject({ phase: 'imported', olderStack: true });
  });

  it('names hermes_not_running', async () => {
    const folder = exportFolder();
    await importFolder(mover(async (_from, options) => {
      options.onStdout('{"phase":"error","error":"hermes_not_running","step":"profiles","message":"m","logTail":[]}');
      return 1;
    }), folder);
    expect(states.at(-1)).toEqual({ phase: 'failed', error: expect.stringMatching(/agent isn’t running/) });
  });

  it('holds an export while an import runs, and Cancel stops the import and keeps the folder', async () => {
    const folder = exportFolder();
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    const m = mover(async (_from, options) => {
      options.onStdout(IMPORT_DEFAULT);
      started();
      await new Promise<void>((resolve) => options.signal?.addEventListener('abort', () => resolve()));
      return SCRIPT_CANCELLED;
    });
    const first = importFolder(m, folder);
    await running;
    expect(await m.exportTo(parent)).toBe(false);
    expect(await m.review(folder)).toBe(false);
    expect(m.cancel()).toBe(true);
    expect(states.at(-1)).toMatchObject({ phase: 'importing', cancelling: true });
    await first;
    expect(states.at(-1)).toEqual({ phase: 'cancelled', action: 'import' });
    expect(fs.readdirSync(folder)).toEqual(['manifest.json']);
    expect(refreshes).toBe(1);
  });

  it('refuses on a stack host that can’t move history', async () => {
    const folder = exportFolder();
    expect(await importFolder(mover(importScript, { unavailable: () => 'remote' }), folder)).toBe(false);
    expect(states).toEqual([]);
  });
});

/** A `boundary.json` for the export folder: `writer` is an agent this install lacks. */
function writeBoundaryFile(folder: string): void {
  const history: BoundaryHistoryFile = {
    format: 'boundary-history/1',
    createdAt: 'c',
    appVersion: '1.2.3',
    source: { stack: 'local' },
    agents: [
      { slug: 'assistant', displayName: 'Marlow', handle: 'Marlow', role: '', builtIn: true, createdAt: 'c', soul: null },
      { slug: 'writer', displayName: 'Writer', handle: 'Writer', role: 'Drafts posts.', builtIn: false, createdAt: 'c', soul: '# Writer\n' },
    ],
    sessions: {
      's-1': { profile: 'default', meta: { agentSlug: 'assistant', projectId: 'p-1' } },
      's-2': { profile: 'default', meta: { agentSlug: 'assistant', channelId: 'r-1' } },
      's-4': { profile: 'default', meta: { agentSlug: 'assistant' } },
      's-w': { profile: 'writer', meta: { agentSlug: 'writer' } },
    },
    standingDmByAgent: { writer: 's-w' },
    channels: [{ id: 'r-1', slug: 'plans', title: 'Plans', sessionId: 's-2', memberSlugs: ['writer', 'gone'], createdAt: 'c', updatedAt: 'c' }],
    channelPosts: { 's-2': [{ id: 'post-1', content: 'x', createdAt: 'c', delivery: 'sent' as never }] },
    projects: [{ id: 'p-1', name: 'Site', kind: 'host-folder', hostPath: '/Users/x/site' }],
    writingVoices: [],
  };
  fs.writeFileSync(path.join(folder, 'boundary.json'), JSON.stringify(history));
}

/** The writer profile imports once it exists, else the stack reports it missing. */
const reviewedImportScript: Script = async (_from, options) => {
  options.onStdout(IMPORT_DEFAULT);
  if (created.includes('writer')) {
    options.onStdout(
      JSON.stringify({ phase: 'profile', profile: 'writer', sessions: 1, imported: 1, skipped: 0, detached: 0, renamed: 0, refused: 0, too_large: 0, invalid: 0, failed: 0, imported_ids: ['s-w'], skipped_ids: [], refused_ids: [], too_large_ids: [], invalid_ids: [], failed_ids: [], renamed_ids: [] })
    );
  } else {
    options.onStdout(IMPORT_MISSING);
  }
  options.onStdout(IMPORT_DONE);
  return 1;
};

describe('chat history import review and reapply (ADR 0070 §5, §6, §8)', () => {
  it('reviews each profile, names the agents this install lacks and offers the exported ones', async () => {
    const folder = exportFolder({
      format: 'assistant-sessions/1',
      profiles: [{ name: 'default', sessions: 4 }, { name: 'coder', sessions: 1 }, { name: 'writer', sessions: 1 }, { name: 'ghost', sessions: 3 }],
    });
    writeBoundaryFile(folder);
    let ran = false;
    const m = mover(async () => {
      ran = true;
      return 0;
    });
    expect(await m.review(folder)).toBe(true);
    expect(ran).toBe(false);
    expect(states.at(-1)).toEqual({
      phase: 'review',
      folder,
      boundaryFile: 'ok',
      profiles: [
        { profile: 'default', label: 'Marlow', sessions: 4, here: true, create: null },
        { profile: 'coder', label: 'Coder', sessions: 1, here: true, create: null },
        { profile: 'writer', label: 'Writer', sessions: 1, here: false, create: { displayName: 'Writer', role: 'Drafts posts.' } },
        { profile: 'ghost', label: null, sessions: 3, here: false, create: null },
      ],
    });
    m.closeReview();
    expect(states.at(-1)).toEqual({ phase: 'idle' });
    expect(await m.importReviewed([])).toBe(false);
  });

  it('reviews a folder without boundary.json, or with one it can’t read', async () => {
    const folder = exportFolder();
    await mover(importScript).review(folder);
    expect(states.at(-1)).toMatchObject({ phase: 'review', boundaryFile: 'missing', profiles: [{ here: true }, { profile: 'writer', here: false, create: null }] });
    fs.writeFileSync(path.join(folder, 'boundary.json'), '{"format":"boundary-history/9"}');
    await mover(importScript).review(folder);
    expect(states.at(-1)).toMatchObject({ phase: 'review', boundaryFile: 'unreadable' });
  });

  it('creates the chosen agents, imports, and reapplies boundary.json to the moved sessions', async () => {
    const folder = exportFolder({ format: 'assistant-sessions/1', profiles: [{ name: 'default', sessions: 4 }, { name: 'writer', sessions: 1 }] });
    writeBoundaryFile(folder);
    const m = mover(reviewedImportScript);
    await m.review(folder);
    // A slug the review didn't offer is ignored.
    expect(await m.importReviewed(['writer', 'coder', 'ghost'])).toBe(true);
    expect(created).toEqual(['writer']);
    expect(states.at(-1)).toMatchObject({
      phase: 'imported',
      agentsCreated: ['Writer'],
      agentsNotCreated: [],
      reapplied: { sessions: 3, rooms: 1, writingVoices: 0, projectsNotFound: ['Site'] },
    });
    // s-4 failed, so it gets nothing; the project isn't on this Mac, so s-1 is under No project.
    expect(Object.keys(store.sessionMeta).sort()).toEqual(['s-1', 's-2', 's-dm', 's-w']);
    expect(store.sessionMeta['s-1']).toEqual({ agentSlug: 'assistant', projectId: null });
    expect(store.standingDmByAgent.writer).toBe('s-w');
    expect(store.channels).toEqual([expect.objectContaining({ id: 'r-1', memberSlugs: ['writer'] })]);
    expect(store.channelPosts['s-2']).toHaveLength(1);
    expect(refreshes).toBe(1);
    expect(logs.find(([message]) => message === 'import agent')?.[1]).toEqual({ profile: 'writer', outcome: 'created' });
    expect(JSON.stringify(logs)).not.toContain('Drafts posts');
  });

  it('changes nothing when the same folder is imported again', async () => {
    const folder = exportFolder({ format: 'assistant-sessions/1', profiles: [{ name: 'default', sessions: 4 }, { name: 'writer', sessions: 1 }] });
    writeBoundaryFile(folder);
    const m = mover(reviewedImportScript);
    await m.review(folder);
    await m.importReviewed(['writer']);
    const after = structuredClone(store);
    await importFolder(m, folder);
    expect(store).toEqual(after);
    expect(states.at(-1)).toMatchObject({ phase: 'imported', agentsCreated: [], reapplied: { sessions: 0, rooms: 0, writingVoices: 0 } });
  });

  it('reports an agent it couldn’t create, and imports the rest', async () => {
    const folder = exportFolder({ format: 'assistant-sessions/1', profiles: [{ name: 'default', sessions: 4 }, { name: 'writer', sessions: 1 }] });
    writeBoundaryFile(folder);
    const m = mover(reviewedImportScript, { createAgent: async () => ({ kind: 'failed', error: 'gateway down' }) });
    await m.review(folder);
    await m.importReviewed(['writer']);
    expect(states.at(-1)).toMatchObject({
      phase: 'imported',
      agentsCreated: [],
      agentsNotCreated: [{ name: 'Writer', error: 'gateway down' }],
      profiles: [{ profile: 'default' }, { profile: 'writer', missing: true }],
    });
    // The room's member whose agent wasn't created is dropped.
    expect(store.channels[0]?.memberSlugs).toEqual([]);
    expect(store.standingDmByAgent.writer).toBeUndefined();
  });
});

describe('agent threads per scope through export and import (quiet start decision 9)', () => {
  const site = {
    id: 'p-site',
    name: 'Site',
    hostPath: '/Users/x/site',
    containerPath: '/opt/projects/site',
    slug: 'site',
    kind: 'host-folder' as const,
    createdAt: 'c',
    updatedAt: 'c',
  };
  const coderImport: Script = async (_from, options) => {
    options.onStdout(
      JSON.stringify({ phase: 'profile', profile: 'coder', sessions: 2, imported: 2, skipped: 0, detached: 0, renamed: 0, refused: 0, too_large: 0, invalid: 0, failed: 0, imported_ids: ['s-dm', 's-site'], skipped_ids: [], refused_ids: [], too_large_ids: [], invalid_ids: [], failed_ids: [], renamed_ids: [] })
    );
    options.onStdout('{"phase":"done","action":"import","imported":2,"skipped":0,"detached":0,"renamed":0,"refused":0,"too_large":0,"invalid":0,"failed":0,"profile_missing":[]}');
    return 0;
  };

  it('reads a boundary.json whose project threads aren’t a map of maps as unreadable', async () => {
    const folder = exportFolder({ format: 'assistant-sessions/1', profiles: [{ name: 'default', sessions: 4 }] });
    writeBoundaryFile(folder);
    const file = path.join(folder, 'boundary.json');
    const history = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(file, JSON.stringify({ ...history, projectThreadsByAgent: { coder: 's-site' } }));
    await mover(importScript).review(folder);
    expect(states.at(-1)).toMatchObject({ phase: 'review', boundaryFile: 'unreadable' });
  });

  it('keeps each agent’s Home and project threads apart from one install to another', async () => {
    store.projectThreadsByAgent = { coder: { 'p-site': 's-site' } };
    store.sessionMeta['s-site'] = { agentSlug: 'coder', projectId: 'p-site' };
    expect(await mover(exportScript, { listProjects: () => [site] }).exportTo(parent)).toBe(true);
    const folder = path.join(parent, 'Boundary history 2026-11-20');
    const exported = JSON.parse(fs.readFileSync(path.join(folder, 'boundary.json'), 'utf8')) as BoundaryHistoryFile;
    expect(exported.standingDmByAgent).toEqual({ coder: 's-dm' });
    expect(exported.projectThreadsByAgent).toEqual({ coder: { 'p-site': 's-site' } });
    fs.writeFileSync(path.join(folder, 'manifest.json'), JSON.stringify({ format: 'assistant-sessions/1', profiles: [{ name: 'coder', sessions: 2 }] }));

    // Another install: the same agent and project, and no threads yet.
    store = { ...structuredClone(STORE), standingDmByAgent: {}, sessionMeta: {} };
    expect(await importFolder(mover(coderImport, { listProjects: () => [site] }), folder)).toBe(true);
    expect(store.standingDmByAgent).toEqual({ coder: 's-dm' });
    expect(store.projectThreadsByAgent).toEqual({ coder: { 'p-site': 's-site' } });
    expect(store.sessionMeta['s-site']).toEqual({ agentSlug: 'coder', projectId: 'p-site' });
  });
});

const VOICE = (id: string, name: string): WritingVoiceRecord => ({
  id,
  name,
  status: 'ready',
  pieces: 5,
  words: 4000,
  createdAt: 'c',
  calibratedAt: 'c',
  sampleHash: 'h',
});

describe('writing voice folders in an export', () => {
  it('copies each exported voice’s folder beside boundary.json, without dotfiles', async () => {
    store.sessionMeta['s-dm'] = { agentSlug: 'coder', writingVoiceId: 'v-1' };
    const files = createFakeStackFiles({
      'userContent:voice/v-1/guide.md': '# Guide\n',
      'userContent:voice/v-1/samples/a.md': 'Sample A\n',
      'userContent:voice/v-1/.DS_Store': 'x',
      'userContent:voice/v-9/guide.md': 'not exported',
    });
    const m = mover(exportScript, {
      files: () => files,
      listWritingVoices: () => [VOICE('v-1', 'Mine'), VOICE('v-9', 'Other')],
    });
    await m.exportTo(parent);
    const voices = path.join(parent, 'Boundary history 2026-11-20', 'voices');
    expect(fs.readdirSync(voices)).toEqual(['v-1']);
    expect(fs.readFileSync(path.join(voices, 'v-1', 'guide.md'), 'utf8')).toBe('# Guide\n');
    expect(fs.readFileSync(path.join(voices, 'v-1', 'samples', 'a.md'), 'utf8')).toBe('Sample A\n');
    expect(fs.existsSync(path.join(voices, 'v-1', '.DS_Store'))).toBe(false);
    expect(fs.statSync(path.join(voices, 'v-1', 'guide.md')).mode & 0o777).toBe(0o600);
    expect(logs.find(([message]) => message === 'export done')?.[1]).toMatchObject({ voices: 1, voicesMissing: 0 });
  });

  it('puts an added voice’s folder back on import, and marks one the export lacks as not calibrated', async () => {
    const folder = exportFolder({ format: 'assistant-sessions/1', profiles: [{ name: 'default', sessions: 4 }] });
    writeBoundaryFile(folder);
    const history = JSON.parse(fs.readFileSync(path.join(folder, 'boundary.json'), 'utf8')) as BoundaryHistoryFile;
    history.sessions['s-1'].meta = { agentSlug: 'assistant', writingVoiceId: 'v-1' };
    history.sessions['s-2'].meta = { agentSlug: 'assistant', channelId: 'r-1', writingVoiceId: 'v-2' };
    history.writingVoices = [VOICE('v-1', 'Mine'), VOICE('v-2', 'Gone')];
    fs.writeFileSync(path.join(folder, 'boundary.json'), JSON.stringify(history));
    fs.mkdirSync(path.join(folder, 'voices', 'v-1', 'samples'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'voices', 'v-1', 'guide.md'), '# Guide\n');
    fs.writeFileSync(path.join(folder, 'voices', 'v-1', 'samples', 'a.md'), 'Sample A\n');
    fs.symlinkSync('/etc/hosts', path.join(folder, 'voices', 'v-1', 'samples', 'link.md'));

    const files = createFakeStackFiles();
    const added: WritingVoiceRecord[] = [];
    await importFolder(mover(importScript, { files: () => files, addWritingVoice: (v) => added.push(v) }), folder);

    expect([...files.files.keys()].sort()).toEqual(['userContent:voice/v-1/guide.md', 'userContent:voice/v-1/samples/a.md']);
    expect(added).toEqual([
      VOICE('v-1', 'Mine'),
      { ...VOICE('v-2', 'Gone'), status: 'not-calibrated', calibratedAt: null, lastError: VOICE_FOLDER_MISSING },
    ]);
    expect(logs.filter(([message]) => message === 'import voice').map(([, data]) => data)).toEqual([
      { voice: 'v-1', folder: 'copied' },
      { voice: 'v-2', folder: 'missing' },
    ]);
  });

  it('leaves a voice folder this stack already has alone', async () => {
    const folder = exportFolder({ format: 'assistant-sessions/1', profiles: [{ name: 'default', sessions: 4 }] });
    fs.mkdirSync(path.join(folder, 'voices', 'v-1'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'voices', 'v-1', 'guide.md'), '# Exported\n');
    const files = createFakeStackFiles({ 'userContent:voice/v-1/guide.md': '# Here\n' });
    expect(await restoreVoiceFolder(files, folder, 'v-1')).toBe('exists');
    expect(files.files.get('userContent:voice/v-1/guide.md')).toBe('# Here\n');
    expect(await restoreVoiceFolder(files, folder, '../v-1')).toBe('missing');
  });
});
