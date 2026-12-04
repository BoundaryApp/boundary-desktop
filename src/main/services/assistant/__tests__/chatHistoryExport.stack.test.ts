/**
 * Stack contract: `scripts/sessions.sh export --dest DIR --json` (CR 0039 R1, stack v0.3.16) as
 * Boundary's Export history runs it (ADR 0070 §2, §14), over a synthetic Hermes home in a
 * throwaway container (sessionsStackKit). Needs the stack's checkout, Docker and the image, not a
 * running stack.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ChatHistoryState } from '../../../../shared/types/chatHistory';
import { createFakeStackFiles } from '../../stackHost/fakeStackFiles';
import { createChatHistoryMover } from '../chatHistory/chatHistoryExport';
import { runSessionsExport } from '../chatHistory/sessionsExport';
import type { HermesAgentsStoreShape } from '../hermes/hermesAgentStore';
import {
  hermesPython,
  makeHermesHome,
  makeStackCopy,
  removeStackCopy,
  seedSessions,
  sessionsSkipReason,
  sessionsStackReady,
  stackCommands,
} from './sessionsStackKit';

/** Text the seeded titles and messages carry; no line Boundary reads may show it. */
const MARKER = 'SYNTHETIC-SECRET';

describe.skipIf(!sessionsStackReady)(`sessions.sh export through Boundary's runner${sessionsStackReady ? '' : ` (skipped: ${sessionsSkipReason})`}`, () => {
  let tmp: string;
  let stack: string;
  let home: string;
  let parent: string;

  const python = hermesPython;

  beforeAll(() => {
    ({ tmp, stack } = makeStackCopy('boundary-history-stack-'));
    home = path.join(tmp, 'home');
    parent = path.join(tmp, 'out');
    fs.mkdirSync(parent);
    makeHermesHome(home, ['coder']);
    seedSessions(home, MARKER, {
      '/opt/data/state.db': [
        { id: 's-chat', messages: 3 },
        { id: 's-room', messages: 2 },
      ],
      '/opt/data/profiles/coder/state.db': [{ id: 's-dm', messages: 4 }],
    });
  });

  afterAll(() => removeStackCopy(tmp));

  it('exports every profile with counts only, then writes boundary.json beside the files', async () => {
    const store: HermesAgentsStoreShape = {
      agents: [
        { slug: 'assistant', displayName: 'Marlow', handle: 'Marlow', role: '', builtIn: true, createdAt: 'c' },
        { slug: 'coder', displayName: 'Coder', handle: 'Coder', role: '', builtIn: false, createdAt: 'c' },
      ],
      standingDmByAgent: { coder: 's-dm' },
      sessionMeta: { 's-chat': { agentSlug: 'assistant' }, 's-dm': { agentSlug: 'coder' }, 's-room': { agentSlug: 'assistant', channelId: 'c-1' } },
      channels: [{ id: 'c-1', slug: 'room', title: 'Room', sessionId: 's-room', memberSlugs: ['coder'], createdAt: 'c', updatedAt: 'u' }],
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
    const states: ChatHistoryState[] = [];
    const logs: unknown[] = [];
    const mover = createChatHistoryMover({
      commands: () => stackCommands(stack),
      files: () => createFakeStackFiles({ 'data:hermes/profiles/coder/SOUL.md': '# Coder\n' }),
      readStore: () => structuredClone(store),
      writeStore: () => {
        throw new Error('an export doesn’t write the agent store');
      },
      addWritingVoice: () => undefined,
      listProfiles: async () => [],
      createAgent: async () => ({ kind: 'failed', error: 'an export creates no agents' }),
      listProjects: () => [],
      listWritingVoices: () => [],
      profileLabel: () => null,
      appVersion: () => 'test',
      source: () => ({ stack: 'local' }),
      unavailable: () => null,
      now: () => new Date(),
      log: (message, data) => logs.push([message, data]),
      onChange: (state) => states.push(state),
      onImported: () => undefined,
      scriptEnv: { SESSIONS_PY: python(home).join(' ') },
    });

    expect(await mover.exportTo(parent)).toBe(true);
    const last = states.at(-1);
    expect(last).toMatchObject({ phase: 'exported', sessions: 3, messages: 9 });
    if (last?.phase !== 'exported') return;
    expect(last.profiles).toEqual([
      { profile: 'default', label: null, sessions: 2, messages: 5 },
      { profile: 'coder', label: null, sessions: 1, messages: 4 },
    ]);
    expect(fs.readdirSync(last.folder).sort()).toEqual(['boundary.json', 'coder.jsonl', 'default.jsonl', 'manifest.json']);
    expect(fs.statSync(path.join(last.folder, 'boundary.json')).mode & 0o777).toBe(0o600);

    const manifest = JSON.parse(fs.readFileSync(path.join(last.folder, 'manifest.json'), 'utf8'));
    expect(manifest.format).toBe('assistant-sessions/1');
    expect(manifest.profiles.map((p: { name: string; sessions: number }) => [p.name, p.sessions])).toEqual([
      ['default', 2],
      ['coder', 1],
    ]);

    const history = JSON.parse(fs.readFileSync(path.join(last.folder, 'boundary.json'), 'utf8'));
    expect(history.format).toBe('boundary-history/1');
    expect(Object.fromEntries(Object.entries(history.sessions).map(([id, s]) => [id, (s as { profile: string }).profile]))).toEqual({
      's-chat': 'default',
      's-dm': 'coder',
      's-room': 'default',
    });

    // Nothing Boundary showed or logged carries a title or message text.
    expect(JSON.stringify([states, logs])).not.toContain(MARKER);
  });

  it('refuses a folder the stack didn’t get empty, as bad_input', async () => {
    const dest = path.join(tmp, 'not-empty');
    fs.mkdirSync(dest);
    fs.writeFileSync(path.join(dest, 'x'), '');
    const outcome = await runSessionsExport({
      commands: stackCommands(stack),
      dest,
      env: { SESSIONS_PY: python(home).join(' ') },
    });
    expect(outcome).toMatchObject({ kind: 'failed', error: 'bad_input' });
  });
});
