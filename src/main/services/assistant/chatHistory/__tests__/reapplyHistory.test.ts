import { describe, expect, it } from 'vitest';
import type { HermesProjectRecord } from '../../../../../shared/types/hermesProjectTypes';
import type { WritingVoiceRecord } from '../../../../../shared/types/writingVoices';
import type { HermesAgentsStoreShape } from '../../hermes/hermesAgentStore';
import type { BoundaryHistoryFile } from '../boundaryHistory';
import { movedSessions, reapplyBoundaryHistory, type ReapplyInput } from '../reapplyHistory';
import type { SessionsImportIds, SessionsImportProfileLine } from '../sessionsImport';

// Reapplying `boundary.json` (ADR 0070 §8) against a fake target store.

const emptyStore = (): HermesAgentsStoreShape => ({
  agents: [{ slug: 'assistant', displayName: 'Marlow', handle: 'Marlow', role: '', builtIn: true, createdAt: 'c' }],
  standingDmByAgent: {},
  sessionMeta: {},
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
});

const voice = (id: string, name: string): WritingVoiceRecord => ({
  id,
  name,
  status: 'ready' as WritingVoiceRecord['status'],
  pieces: 1,
  words: 10,
  createdAt: 'c',
  calibratedAt: null,
  sampleHash: 'h',
});

const project = (id: string, hostPath: string, kind: HermesProjectRecord['kind'] = 'host-folder'): HermesProjectRecord => ({
  id,
  name: id,
  hostPath,
  containerPath: '/c',
  slug: id,
  kind,
  createdAt: 'c',
  updatedAt: 'c',
});

const history = (overrides: Partial<BoundaryHistoryFile> = {}): BoundaryHistoryFile => ({
  format: 'boundary-history/1',
  createdAt: 'c',
  appVersion: '1',
  source: { stack: 'local' },
  agents: [],
  sessions: {},
  standingDmByAgent: {},
  channels: [],
  channelPosts: {},
  projects: [],
  writingVoices: [],
  ...overrides,
});

const noIds: SessionsImportIds = { imported: [], skipped: [], renamed: [], refused: [], tooLarge: [], invalid: [], failed: [] };

const line = (profile: string, ids: Partial<SessionsImportIds>, complete = true): SessionsImportProfileLine => ({
  status: 'imported',
  profile,
  sessions: 0,
  imported: 0,
  skipped: 0,
  detached: 0,
  renamed: 0,
  refused: 0,
  tooLarge: 0,
  invalid: 0,
  failed: 0,
  ids: { ...noIds, ...ids },
  complete,
});

function run(input: Partial<ReapplyInput> & { history: BoundaryHistoryFile; lines: SessionsImportProfileLine[] }) {
  const { lines, ...rest } = input;
  return reapplyBoundaryHistory({
    target: emptyStore(),
    sessions: movedSessions(lines, input.history),
    projects: [],
    voices: [],
    createdAgents: [],
    ...rest,
  });
}

/** The store after the patch is written. */
const written = (target: HermesAgentsStoreShape, patch: Partial<HermesAgentsStoreShape>): HermesAgentsStoreShape => ({
  ...target,
  ...structuredClone(patch),
});

describe('movedSessions', () => {
  it('takes imported and skipped ids from a v0.3.17 line', () => {
    const { moved, listed } = movedSessions([line('default', { imported: ['a'], skipped: ['b'], failed: ['c'] })], null);
    expect([...moved].sort()).toEqual(['a', 'b']);
    expect([...listed].sort()).toEqual(['a', 'b', 'c']);
  });

  it('falls back to the profile’s boundary.json sessions minus the error ids on an older stack', () => {
    const h = history({ sessions: { a: { profile: 'default' }, b: { profile: 'default' }, w: { profile: 'writer' } } });
    const { moved } = movedSessions([line('default', { failed: ['b'] }, false)], h);
    expect([...moved]).toEqual(['a']);
  });

  it('moves nothing for a missing profile', () => {
    const h = history({ sessions: { w: { profile: 'writer' } } });
    expect([...movedSessions([{ status: 'profile_missing', profile: 'writer', sessions: 1 }], h).moved]).toEqual([]);
  });
});

describe('reapplyBoundaryHistory', () => {
  it('applies only to moved sessions and their aliases', () => {
    const h = history({
      sessions: {
        a: { profile: 'default', meta: { agentSlug: 'assistant' }, speakers: [{ ordinal: 1, agentSlug: 'assistant' }], aliases: ['run-a'] },
        'run-a': { profile: 'default', meta: { agentSlug: 'assistant' } },
        f: { profile: 'default', meta: { agentSlug: 'assistant' } },
      },
    });
    const result = run({ history: h, lines: [line('default', { imported: ['a'], failed: ['f'] })] });
    expect(Object.keys(result.patch.sessionMeta ?? {}).sort()).toEqual(['a', 'run-a']);
    expect(result.patch.sessionSpeakers).toEqual({ a: [{ ordinal: 1, agentSlug: 'assistant' }] });
    expect(result.patch.sessionAliases).toEqual({ 'run-a': 'a' });
    expect(result.sessions).toBe(2);
  });

  it('keeps every record the target already has for a session', () => {
    const target = emptyStore();
    target.sessionMeta.a = { agentSlug: 'assistant', projectId: 'mine' };
    target.replyEndings.a = { '3': 'stopped' as never };
    const h = history({
      sessions: { a: { profile: 'default', meta: { agentSlug: 'assistant', projectId: 'theirs' }, replyEndings: { '9': 'interrupted' as never }, noReplies: { '2': {} as never } } },
    });
    const result = run({ target, history: h, lines: [line('default', { skipped: ['a'] })] });
    expect(result.patch.sessionMeta).toBeUndefined();
    expect(result.patch.replyEndings).toBeUndefined();
    expect(result.patch.noReplies).toEqual({ a: { '2': {} } });
  });

  it('files a chat under the same project id, else the same kind and path, else No project, naming what wasn’t found', () => {
    const h = history({
      sessions: {
        a: { profile: 'default', meta: { agentSlug: 'assistant', projectId: 'p-same' } },
        b: { profile: 'default', meta: { agentSlug: 'assistant', projectId: 'p-path' } },
        c: { profile: 'default', meta: { agentSlug: 'assistant', projectId: 'p-gone' } },
        d: { profile: 'default', meta: { agentSlug: 'assistant', projectId: null } },
      },
      projects: [
        { id: 'p-path', name: 'Site', kind: 'host-folder', hostPath: '/Users/x/site' },
        { id: 'p-gone', name: 'Old notes', kind: 'host-folder', hostPath: '/Users/x/notes' },
      ],
    });
    const result = run({
      history: h,
      lines: [line('default', { imported: ['a', 'b', 'c', 'd'] })],
      // Same path but another kind doesn't match.
      projects: [project('p-same', '/a'), project('p-here', '/Users/x/site'), project('p-empty', '/Users/x/notes', 'empty')],
    });
    const meta = result.patch.sessionMeta!;
    expect(meta.a.projectId).toBe('p-same');
    expect(meta.b.projectId).toBe('p-here');
    expect(meta.c.projectId).toBeNull();
    expect(meta.d.projectId).toBeNull();
    expect(result.projectsNotFound).toEqual(['Old notes']);
  });

  it('adds a writing voice this stack lacks, unless one has the same name, and points records at it', () => {
    const h = history({
      sessions: {
        a: {
          profile: 'default',
          meta: { agentSlug: 'assistant', writingVoiceId: 'v-new' },
          writingVoiceMarks: [{ id: 'm', at: 'c', kind: 'kept', voiceId: 'v-named', voiceName: 'Plain' }],
          promptWritingVoices: { '4': 'v-here' },
        },
      },
      writingVoices: [voice('v-new', 'Warm'), voice('v-named', 'Plain'), voice('v-here', 'Mine')],
    });
    const result = run({
      history: h,
      lines: [line('default', { imported: ['a'] })],
      voices: [voice('v-here', 'Mine'), voice('v-local-plain', 'Plain')],
    });
    expect(result.addVoices.map((v) => v.id)).toEqual(['v-new']);
    expect(result.patch.sessionMeta?.a.writingVoiceId).toBe('v-new');
    expect(result.patch.sessionWritingVoiceMarks?.a[0].voiceId).toBe('v-local-plain');
    expect(result.patch.promptWritingVoices?.a).toEqual({ '4': 'v-here' });
  });

  it('sets a standing DM only when the agent has none here', () => {
    const target = emptyStore();
    target.agents.push(
      { slug: 'coder', displayName: 'Coder', handle: 'Coder', role: '', builtIn: false, createdAt: 'c' },
      { slug: 'writer', displayName: 'Writer', handle: 'Writer', role: '', builtIn: false, createdAt: 'c' }
    );
    target.standingDmByAgent = { coder: 'dm-here', writer: null };
    const h = history({
      sessions: { 'dm-c': { profile: 'coder' }, 'dm-w': { profile: 'writer' }, 'dm-x': { profile: 'gone' } },
      standingDmByAgent: { coder: 'dm-c', writer: 'dm-w', gone: 'dm-x' },
    });
    const result = run({ target, history: h, lines: [line('coder', { imported: ['dm-c'] }), line('writer', { imported: ['dm-w'] })] });
    expect(result.patch.standingDmByAgent).toEqual({ coder: 'dm-here', writer: 'dm-w' });
  });

  it('sets project threads under the matching project here, only where the agent has none (quiet start decision 9)', () => {
    const target = emptyStore();
    target.agents.push(
      { slug: 'coder', displayName: 'Coder', handle: 'Coder', role: '', builtIn: false, createdAt: 'c' },
      { slug: 'writer', displayName: 'Writer', handle: 'Writer', role: '', builtIn: false, createdAt: 'c' }
    );
    target.projectThreadsByAgent = { writer: { 'p-same': 'w-here' } };
    const h = history({
      sessions: {
        'c-same': { profile: 'coder' },
        'c-moved': { profile: 'coder' },
        'c-lost': { profile: 'coder' },
        'w-same': { profile: 'writer' },
        'x-same': { profile: 'gone' },
      },
      projectThreadsByAgent: {
        coder: { 'p-same': 'c-same', 'p-old': 'c-moved', 'p-lost': 'c-lost' },
        writer: { 'p-same': 'w-same' },
        gone: { 'p-same': 'x-same' },
      },
      projects: [
        { id: 'p-same', name: 'same', kind: 'host-folder', hostPath: '/Users/x/same' },
        { id: 'p-old', name: 'old', kind: 'host-folder', hostPath: '/Users/x/site' },
        { id: 'p-lost', name: 'lost', kind: 'host-folder', hostPath: '/Users/x/lost' },
      ],
    });
    const result = run({
      target,
      history: h,
      projects: [project('p-same', '/Users/x/same'), project('p-site', '/Users/x/site')],
      lines: [line('coder', { imported: ['c-same', 'c-moved', 'c-lost'] }), line('writer', { imported: ['w-same'] })],
    });
    // A thread whose project has no match here stays a side chat of its agent.
    expect(result.patch.projectThreadsByAgent).toEqual({
      writer: { 'p-same': 'w-here' },
      coder: { 'p-same': 'c-same', 'p-site': 'c-moved' },
    });
    expect(result.patch.standingDmByAgent).toBeUndefined();
  });

  it('reads a file from before project threads as having none', () => {
    const target = emptyStore();
    target.agents.push({ slug: 'coder', displayName: 'Coder', handle: 'Coder', role: '', builtIn: false, createdAt: 'c' });
    const h = history({ sessions: { 'dm-c': { profile: 'coder' } }, standingDmByAgent: { coder: 'dm-c' } });
    const result = run({ target, history: h, lines: [line('coder', { imported: ['dm-c'] })] });
    expect(result.patch.standingDmByAgent).toEqual({ coder: 'dm-c' });
    expect(result.patch.projectThreadsByAgent).toBeUndefined();
  });

  it('adds new rooms with their posts, minus members whose agent isn’t here, and keeps rooms it has', () => {
    const target = emptyStore();
    target.agents.push({ slug: 'coder', displayName: 'Coder', handle: 'Coder', role: '', builtIn: false, createdAt: 'c' });
    target.channels = [{ id: 'r-here', slug: 'mine', title: 'Mine', sessionId: 's-here', memberSlugs: [], createdAt: 'c', updatedAt: 'c' }];
    const room = (id: string, sessionId: string) => ({
      id,
      slug: id,
      title: id,
      sessionId,
      memberSlugs: ['coder', 'writer'],
      createdAt: 'c',
      updatedAt: 'c',
      projectId: 'p-1',
    });
    const post = { id: 'post', content: 'x', createdAt: 'c', delivery: 'sent' as never };
    const h = history({
      channels: [
        room('r-here', 's-here'),
        room('r-new', 's-new'),
        // Its session failed to import, so the room isn't added.
        room('r-failed', 's-failed'),
        // Hermes never held its session, so the room is added with its posts.
        room('r-quiet', 's-quiet'),
      ],
      channelPosts: { 's-here': [post], 's-new': [post], 's-failed': [post], 's-quiet': [post] },
      projects: [{ id: 'p-1', name: 'Site', kind: 'host-folder', hostPath: '/s' }],
    });
    const result = run({ target, history: h, lines: [line('default', { imported: ['s-new'], failed: ['s-failed'] })], projects: [project('p-1', '/s')] });
    expect(result.patch.channels?.map((c) => [c.id, c.memberSlugs, c.projectId])).toEqual([
      ['r-here', [], undefined],
      ['r-new', ['coder'], 'p-1'],
      ['r-quiet', ['coder'], 'p-1'],
    ]);
    expect(Object.keys(result.patch.channelPosts ?? {}).sort()).toEqual(['s-new', 's-quiet']);
    expect(result.rooms).toBe(2);
  });

  it('gives an agent this import created its exported writing voices', () => {
    const target = emptyStore();
    target.agents.push({ slug: 'writer', displayName: 'Writer', handle: 'Writer', role: '', builtIn: false, createdAt: 'c' });
    const h = history({
      agents: [{ slug: 'writer', displayName: 'Writer', handle: 'Writer', role: '', builtIn: false, createdAt: 'c', chatRepliesVoiceId: 'v-1', soul: null }],
      writingVoices: [voice('v-1', 'Warm')],
    });
    const result = run({ target, history: h, lines: [], createdAgents: ['writer'] });
    expect(result.patch.agents?.[1]).toMatchObject({ slug: 'writer', chatRepliesVoiceId: 'v-1' });
    expect(result.addVoices.map((v) => v.id)).toEqual(['v-1']);
    // An agent that was here already keeps its voices.
    expect(run({ target, history: h, lines: [] }).patch.agents).toBeUndefined();
  });

  it('changes nothing when applied a second time', () => {
    const target = emptyStore();
    const h = history({
      sessions: {
        a: { profile: 'default', meta: { agentSlug: 'assistant', projectId: 'p-gone', writingVoiceId: 'v-1' }, aliases: ['run-a'] },
        r: { profile: 'default', meta: { agentSlug: 'assistant', channelId: 'room' } },
      },
      channels: [{ id: 'room', slug: 'room', title: 'Room', sessionId: 'r', memberSlugs: [], createdAt: 'c', updatedAt: 'c' }],
      channelPosts: { r: [{ id: 'post', content: 'x', createdAt: 'c', delivery: 'sent' as never }] },
      projects: [{ id: 'p-gone', name: 'Gone', kind: 'host-folder', hostPath: '/g' }],
      writingVoices: [voice('v-1', 'Warm')],
    });
    const lines = [line('default', { imported: ['a', 'r'] })];
    const first = run({ target, history: h, lines });
    expect(first.sessions).toBe(2);
    const second = run({ target: written(target, first.patch), history: h, lines, voices: first.addVoices });
    expect(second.patch).toEqual({});
    expect(second.addVoices).toEqual([]);
    expect(second.sessions).toBe(0);
    expect(second.rooms).toBe(0);
  });
});
