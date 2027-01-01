/**
 * Stack contract: `scripts/sessions.sh import --from DIR --json` (CR 0039 R1–R3, R5, R6, stack
 * v0.3.17) as Boundary's Import history runs it (ADR 0070 §7, §14). Exports one synthetic Hermes
 * home and imports it into another, each in a throwaway container (sessionsStackKit): a title the
 * target holds is renamed, a session already there is skipped, a profile the target lacks is
 * reported, a second import skips every session, and messages keep their order and times. A `boundary.json` written beside the export
 * is reviewed, its missing agent created and its records reapplied after the real import (ADR
 * 0070 §5, §6, §8). Needs the stack's checkout, Docker and the image, not a running stack.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ChatHistoryState } from '../../../../shared/types/chatHistory';
import { toUnixSeconds } from '../../../../shared/messageTime';
import type { HermesProjectRecord } from '../../../../shared/types/hermesProjectTypes';
import type { BoundaryHistoryFile } from '../chatHistory/boundaryHistory';
import type { HermesAgentsStoreShape } from '../hermes/hermesAgentStore';
import { createFakeStackFiles } from '../../stackHost/fakeStackFiles';
import { createChatHistoryMover } from '../chatHistory/chatHistoryExport';
import { runSessionsExport } from '../chatHistory/sessionsExport';
import { runSessionsImport, type SessionsImportProfileLine } from '../chatHistory/sessionsImport';
import {
  hermesPython,
  makeHermesHome,
  makeHermesProfile,
  makeStackCopy,
  removeStackCopy,
  runHermesPython,
  seedSessions,
  sessionsSkipReason,
  sessionsStackReady,
  stackCommands,
} from './sessionsStackKit';

/** Text the seeded titles and messages carry; no line Boundary reads may show it. */
const MARKER = 'SYNTHETIC-SECRET';
const SHARED_TITLE = `${MARKER} Weekly plan`;

describe.skipIf(!sessionsStackReady)(
  `sessions.sh import through Boundary's runner${sessionsStackReady ? '' : ` (skipped: ${sessionsSkipReason})`}`,
  () => {
    let tmp: string;
    let stack: string;
    let source: string;
    let target: string;
    let folder: string;

    beforeAll(async () => {
      ({ tmp, stack } = makeStackCopy('boundary-history-import-'));
      source = path.join(tmp, 'source');
      target = path.join(tmp, 'target');
      folder = path.join(tmp, 'export');
      // The target lacks `writer`.
      makeHermesHome(source, ['coder', 'writer']);
      makeHermesHome(target, ['coder']);
      seedSessions(source, MARKER, {
        '/opt/data/state.db': [
          { id: 's-chat-000000000001', messages: 3, title: SHARED_TITLE },
          { id: 's-room', messages: 2 },
        ],
        '/opt/data/profiles/coder/state.db': [{ id: 's-dm', messages: 4 }],
        '/opt/data/profiles/writer/state.db': [{ id: 's-w', messages: 1 }],
      });
      // The target already holds `s-room`, and another session titled like `s-chat-…`.
      seedSessions(target, MARKER, {
        '/opt/data/state.db': [
          { id: 's-room', messages: 2 },
          { id: 't-other', messages: 1, title: SHARED_TITLE },
        ],
      });
      const exported = await runSessionsExport({ commands: stackCommands(stack), dest: folder, env: { SESSIONS_PY: hermesPython(source).join(' ') } });
      expect(exported.kind).toBe('done');
    });

    afterAll(() => removeStackCopy(tmp));

    it('imports into matching profiles, renames a held title, skips what is there and reports a missing profile', async () => {
      const states: ChatHistoryState[] = [];
      const logs: unknown[] = [];
      let refreshes = 0;
      const mover = createChatHistoryMover({
        commands: () => stackCommands(stack),
        files: () => createFakeStackFiles({}),
        readStore: () => {
          throw new Error('a folder without boundary.json reapplies nothing');
        },
        writeStore: () => {
          throw new Error('a folder without boundary.json reapplies nothing');
        },
        addWritingVoice: () => undefined,
        listProfiles: async () => ['coder'],
        createAgent: async () => ({ kind: 'failed', error: 'no agents are created here' }),
        listProjects: () => [],
        listWritingVoices: () => [],
        profileLabel: () => null,
        appVersion: () => 'test',
        source: () => ({ stack: 'local' }),
        unavailable: () => null,
        now: () => new Date(),
        log: (message, data) => logs.push([message, data]),
        onChange: (state) => states.push(state),
        onImported: () => (refreshes += 1),
        scriptEnv: { SESSIONS_PY: hermesPython(target).join(' ') },
      });

      // Import's path: the review, then the import with no agents to create.
      expect(await mover.review(folder)).toBe(true);
      expect(states.at(-1)).toMatchObject({ phase: 'review', boundaryFile: 'missing' });
      expect(await mover.importReviewed([])).toBe(true);
      const zero = { imported: 0, skipped: 0, renamed: 0, refused: 0, tooLarge: 0, invalid: 0, failed: 0 };
      expect(states.at(-1)).toEqual({
        phase: 'imported',
        folder,
        olderStack: false,
        agentsCreated: [],
        agentsNotCreated: [],
        reapplied: null,
        profiles: [
          { profile: 'default', label: null, sessions: 2, missing: false, ...zero, imported: 1, renamed: 1, skipped: 1 },
          { profile: 'coder', label: null, sessions: 1, missing: false, ...zero, imported: 1 },
          { profile: 'writer', label: null, sessions: 1, missing: true, ...zero },
        ],
      });
      expect(refreshes).toBe(1);

      // The target now holds the imported ids, `s-chat-…` under Hermes' id-tail suffix. Only the
      // synthetic title is read back.
      const held = JSON.parse(
        runHermesPython(
          target,
          `
import json, sqlite3
out = {}
for name, path in (("default", "/opt/data/state.db"), ("coder", "/opt/data/profiles/coder/state.db")):
    db = sqlite3.connect(path)
    out[name] = {row[0]: row[1] for row in db.execute("select id, title from sessions")}
print(json.dumps(out))
`
        )
      );
      expect(Object.keys(held.default).sort()).toEqual(['s-chat-000000000001', 's-room', 't-other']);
      expect(held.default['s-chat-000000000001']).toBe(`${SHARED_TITLE} (000000000001)`);
      expect(Object.keys(held.coder)).toEqual(['s-dm']);

      expect(JSON.stringify([states, logs])).not.toContain(MARKER);
    });

    it('skips every session on a second import, and its id lists cover the manifest’s session ids', async () => {
      const lines: SessionsImportProfileLine[] = [];
      const outcome = await runSessionsImport({
        commands: stackCommands(stack),
        from: folder,
        env: { SESSIONS_PY: hermesPython(target).join(' ') },
        onProfile: (line) => lines.push(line),
      });
      expect(outcome.kind).toBe('done');
      const manifest = JSON.parse(fs.readFileSync(path.join(folder, 'manifest.json'), 'utf8')) as {
        profiles: Array<{ name: string; session_ids: string[] }>;
      };
      for (const line of lines) {
        const expected = manifest.profiles.find((p) => p.name === line.profile)?.session_ids.sort();
        if (line.status === 'profile_missing') {
          expect(line.profile).toBe('writer');
          expect(expected).toEqual(['s-w']);
          continue;
        }
        expect(line).toMatchObject({ imported: 0, failed: 0, complete: true });
        const { imported, skipped, refused, tooLarge, invalid, failed } = line.ids;
        expect([...imported, ...skipped, ...refused, ...tooLarge, ...invalid, ...failed].sort()).toEqual(expected);
        expect(skipped.sort()).toEqual(expected);
      }
      expect(JSON.stringify(lines)).not.toContain(MARKER);
    });

    it('keeps each message’s order and time, and a time of 0 as no time', async () => {
      const dated = path.join(tmp, 'target-dated');
      makeHermesHome(dated, ['coder']);
      const from = path.join(tmp, 'dated');
      fs.mkdirSync(from, { mode: 0o700 });
      // 600 messages, one every ten minutes, one of them without a time.
      const start = Math.floor(Date.now() / 1000) - 12 * 86_400;
      const messages = Array.from({ length: 600 }, (_, n) => ({
        role: n % 2 === 0 ? 'user' : 'assistant',
        content: `Message ${n}`,
        timestamp: n === 226 ? 0 : start + n * 600,
      }));
      const session = { id: 's-dated', source: 'boundary', title: 'Dated', started_at: start, messages };
      fs.writeFileSync(path.join(from, 'coder.jsonl'), `${JSON.stringify(session)}\n`, { mode: 0o600 });
      const profile = { name: 'coder', file: 'coder.jsonl', sessions: 1, messages: messages.length, session_ids: ['s-dated'] };
      fs.writeFileSync(path.join(from, 'manifest.json'), JSON.stringify({ format: 'assistant-sessions/1', profiles: [profile] }), { mode: 0o600 });

      const outcome = await runSessionsImport({ commands: stackCommands(stack), from, env: { SESSIONS_PY: hermesPython(dated).join(' ') } });
      expect(outcome).toMatchObject({ kind: 'done', profiles: [{ profile: 'coder', imported: 1 }] });

      const held = JSON.parse(
        runHermesPython(
          dated,
          `
import json, sqlite3
db = sqlite3.connect("/opt/data/profiles/coder/state.db")
print(json.dumps(db.execute("select role, content, timestamp from messages where session_id = 's-dated' order by id").fetchall()))
`
        )
      ) as Array<[string, string, number]>;
      expect(held).toEqual(messages.map((m) => [m.role, m.content, m.timestamp]));
      // As Boundary reads a history's times.
      expect(held.flatMap(([, , at], n) => (toUnixSeconds(at) === null ? [n] : []))).toEqual([226]);
    });

    it('creates the missing agent, imports into it and reapplies boundary.json, once', async () => {
      // A second target with no sessions and only `coder`, and an export folder that adds
      // Boundary's records beside the stack's files.
      const fresh = path.join(tmp, 'target-fresh');
      makeHermesHome(fresh, ['coder']);
      const withRecords = path.join(tmp, 'export-with-records');
      fs.cpSync(folder, withRecords, { recursive: true });
      const history: BoundaryHistoryFile = {
        format: 'boundary-history/1',
        createdAt: 'c',
        appVersion: 'test',
        source: { stack: 'local' },
        agents: [
          { slug: 'coder', displayName: 'Coder', handle: 'Coder', role: 'Codes.', builtIn: false, createdAt: 'c', soul: '# Coder\n' },
          { slug: 'writer', displayName: 'Writer', handle: 'Writer', role: 'Writes.', builtIn: false, createdAt: 'c', soul: '# Writer\n' },
        ],
        sessions: {
          's-chat-000000000001': { profile: 'default', meta: { agentSlug: 'assistant', projectId: 'p-src' } },
          's-room': { profile: 'default', meta: { agentSlug: 'assistant', channelId: 'r-1' } },
          's-dm': { profile: 'coder', meta: { agentSlug: 'coder' } },
          's-w': { profile: 'writer', meta: { agentSlug: 'writer' }, speakers: [{ ordinal: 1, agentSlug: 'writer' }] },
        },
        standingDmByAgent: { coder: 's-dm', writer: 's-w' },
        channels: [{ id: 'r-1', slug: 'plans', title: 'Plans', sessionId: 's-room', memberSlugs: ['coder', 'writer'], createdAt: 'c', updatedAt: 'c' }],
        channelPosts: { 's-room': [{ id: 'post-1', content: `${MARKER} post`, createdAt: 'c', delivery: 'sent' as never }] },
        projects: [{ id: 'p-src', name: 'Site', kind: 'host-folder', hostPath: '/Users/x/site' }],
        writingVoices: [],
      };
      fs.writeFileSync(path.join(withRecords, 'boundary.json'), JSON.stringify(history), { mode: 0o600 });

      let store: HermesAgentsStoreShape = {
        agents: [
          { slug: 'assistant', displayName: 'Marlow', handle: 'Marlow', role: '', builtIn: true, createdAt: 'c' },
          { slug: 'coder', displayName: 'Coder', handle: 'Coder', role: 'Codes.', builtIn: false, createdAt: 'c' },
        ],
        standingDmByAgent: { coder: null },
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
      };
      const here: HermesProjectRecord = {
        id: 'p-here',
        name: 'Site',
        hostPath: '/Users/x/site',
        containerPath: '/c',
        slug: 'site',
        kind: 'host-folder',
        createdAt: 'c',
        updatedAt: 'c',
      };
      const states: ChatHistoryState[] = [];
      const logs: unknown[] = [];
      const souls: Record<string, string | null> = {};
      const mover = createChatHistoryMover({
        commands: () => stackCommands(stack),
        files: () => createFakeStackFiles({}),
        readStore: () => structuredClone(store),
        writeStore: (patch) => {
          store = { ...store, ...structuredClone(patch) };
        },
        addWritingVoice: () => undefined,
        // As `sessions_move.py profiles` lists them: the folders under profiles/.
        listProfiles: async () => fs.readdirSync(path.join(fresh, 'profiles')).filter((n) => !n.startsWith('.')),
        // Hermes's profiles.create makes the profile before it replies (checked in the image).
        createAgent: async (agent) => {
          makeHermesProfile(fresh, agent.slug);
          souls[agent.slug] = agent.soul;
          store.agents.push({ slug: agent.slug, displayName: agent.displayName, handle: agent.handle, role: agent.role, builtIn: false, createdAt: agent.createdAt });
          return { kind: 'created' };
        },
        listProjects: () => [here],
        listWritingVoices: () => [],
        profileLabel: () => null,
        appVersion: () => 'test',
        source: () => ({ stack: 'local' }),
        unavailable: () => null,
        now: () => new Date(),
        log: (message, data) => logs.push([message, data]),
        onChange: (state) => states.push(state),
        onImported: () => undefined,
        scriptEnv: { SESSIONS_PY: hermesPython(fresh).join(' ') },
      });

      await mover.review(withRecords);
      expect(states.at(-1)).toMatchObject({
        phase: 'review',
        boundaryFile: 'ok',
        profiles: [
          { profile: 'default', here: true },
          { profile: 'coder', here: true },
          { profile: 'writer', here: false, create: { displayName: 'Writer', role: 'Writes.' } },
        ],
      });
      expect(await mover.importReviewed(['writer'])).toBe(true);
      expect(souls).toEqual({ writer: '# Writer\n' });
      const done = states.at(-1);
      expect(done).toMatchObject({
        phase: 'imported',
        agentsCreated: ['Writer'],
        reapplied: { sessions: 4, rooms: 1, writingVoices: 0, projectsNotFound: [] },
      });
      if (done?.phase !== 'imported') return;
      expect(done.profiles.map((p) => [p.profile, p.imported, p.missing])).toEqual([
        ['default', 2, false],
        ['coder', 1, false],
        ['writer', 1, false],
      ]);
      expect(store.sessionMeta['s-chat-000000000001']).toEqual({ agentSlug: 'assistant', projectId: 'p-here' });
      expect(store.sessionMeta['s-w']).toEqual({ agentSlug: 'writer' });
      expect(store.sessionSpeakers['s-w']).toEqual([{ ordinal: 1, agentSlug: 'writer' }]);
      expect(store.standingDmByAgent).toEqual({ coder: 's-dm', writer: 's-w' });
      expect(store.channels.map((c) => [c.id, c.memberSlugs])).toEqual([['r-1', ['coder', 'writer']]]);
      expect(store.channelPosts['s-room']).toHaveLength(1);

      // Import again on the same folder: every session is skipped and nothing in the store changes.
      const after = structuredClone(store);
      await mover.review(withRecords);
      expect(await mover.importReviewed([])).toBe(true);
      expect(store).toEqual(after);
      expect(states.at(-1)).toMatchObject({ phase: 'imported', reapplied: { sessions: 0, rooms: 0 } });

      expect(JSON.stringify([states, logs])).not.toContain(MARKER);
    });
  }
);
