import { type AgentProfile, BUILTIN_ASSISTANT_SLUG } from '../../../../shared/types/hermesAgentTypes';
import type { ChannelRecord } from '../../../../shared/types/hermesChannelTypes';
import type { HermesProjectRecord } from '../../../../shared/types/hermesProjectTypes';
import type { WritingVoiceRecord } from '../../../../shared/types/writingVoices';
import type { HermesAgentsStoreShape, SessionMeta } from '../hermes/hermesAgentStore';
import type { BoundaryHistoryFile, ExportedSession } from './boundaryHistory';
import type { SessionsImportProfileLine } from './sessionsImport';

// Reapplying `boundary.json` after the stack's import (ADR 0070 §8). Pure: it reads a copy of the
// agent store and returns the keys to write, the writing voices to add and what it did. Nothing
// the target already holds is replaced, so applying the same folder twice changes nothing.

/** The sessions Boundary's records go to, from the import's profile lines. */
export interface MovedSessions {
  /** Imported or already here. */
  moved: Set<string>;
  /** Every session id an import line named, moved or not. */
  listed: Set<string>;
}

/**
 * Imported and skipped ids from each profile line. A line from a stack older than v0.3.17 has
 * no `imported_ids` or `skipped_ids`, so its moved sessions are the `boundary.json` sessions of
 * that profile minus the ids it refused, found too large, couldn't read or failed.
 */
export function movedSessions(lines: SessionsImportProfileLine[], history: BoundaryHistoryFile | null): MovedSessions {
  const moved = new Set<string>();
  const listed = new Set<string>();
  for (const line of lines) {
    if (line.status !== 'imported') continue;
    const { imported, skipped, refused, tooLarge, invalid, failed } = line.ids;
    for (const id of [...imported, ...skipped, ...refused, ...tooLarge, ...invalid, ...failed]) listed.add(id);
    if (line.complete) {
      for (const id of [...imported, ...skipped]) moved.add(id);
      continue;
    }
    const notMoved = new Set([...refused, ...tooLarge, ...invalid, ...failed]);
    for (const [id, session] of Object.entries(history?.sessions ?? {})) {
      if (session.profile !== line.profile || notMoved.has(id)) continue;
      moved.add(id);
      listed.add(id);
    }
  }
  return { moved, listed };
}

export interface ReapplyInput {
  /** A copy of this install's agent store, after any agents were created. */
  target: HermesAgentsStoreShape;
  history: BoundaryHistoryFile;
  sessions: MovedSessions;
  /** This Mac's projects. */
  projects: HermesProjectRecord[];
  /** This stack's writing voices. */
  voices: WritingVoiceRecord[];
  /** Agents this import created, whose writing voices are set from the export. */
  createdAgents: string[];
}

export interface ReapplyResult {
  /** Store keys to write; each value is the whole new value of that key. Empty when nothing changed. */
  patch: Partial<HermesAgentsStoreShape>;
  /** Writing voices to add to this stack. */
  addVoices: WritingVoiceRecord[];
  /** Sessions that got at least one record. */
  sessions: number;
  rooms: number;
  /** Names of exported projects this Mac has no match for; their chats are filed under No project. */
  projectsNotFound: string[];
}

/** Per-session maps reapplied as whole entries, keyed like `ExportedSession`. */
const SESSION_ENTRIES = [
  ['sessionSpeakers', 'speakers'],
  ['sessionInferenceMarks', 'inferenceMarks'],
  ['sessionProjectMarks', 'projectMarks'],
  ['replyEndings', 'replyEndings'],
  ['replyWritingVoices', 'replyWritingVoices'],
  ['noReplies', 'noReplies'],
] as const satisfies ReadonlyArray<readonly [keyof HermesAgentsStoreShape, keyof ExportedSession]>;

type SessionMap = Record<string, unknown>;

export function reapplyBoundaryHistory(input: ReapplyInput): ReapplyResult {
  const { target, history, sessions } = input;
  const patch: Partial<HermesAgentsStoreShape> = {};
  /** The target's value for `key`, copied once into the patch before the first change. */
  const writable = <K extends keyof HermesAgentsStoreShape>(key: K): NonNullable<HermesAgentsStoreShape[K]> => {
    if (!(key in patch)) {
      const current = target[key];
      patch[key] = (Array.isArray(current) ? [...current] : { ...((current ?? {}) as object) }) as HermesAgentsStoreShape[K];
    }
    return patch[key] as NonNullable<HermesAgentsStoreShape[K]>;
  };

  // Projects: the same id, else the same kind and host path, else No project.
  const projectsHere = new Map(input.projects.map((p) => [p.id, p]));
  const exportedProjects = new Map(history.projects.map((p) => [p.id, p]));
  const notFound = new Set<string>();
  const project = (id: string | null | undefined): string | null | undefined => {
    if (id === undefined || id === null) return id;
    if (projectsHere.has(id)) return id;
    const exported = exportedProjects.get(id);
    const match = exported && input.projects.find((p) => p.kind === exported.kind && p.hostPath === exported.hostPath);
    if (match) return match.id;
    if (exported) notFound.add(exported.name);
    return null;
  };

  // Writing voices: the same id, else one with the same name here, else added from the export.
  const voicesHere = new Map(input.voices.map((v) => [v.id, v]));
  const exportedVoices = new Map(history.writingVoices.map((v) => [v.id, v]));
  const addVoices: WritingVoiceRecord[] = [];
  const voice = (id: string | null | undefined): string | null | undefined => {
    if (!id || voicesHere.has(id)) return id;
    const exported = exportedVoices.get(id);
    if (!exported) return id;
    const sameName = [...voicesHere.values()].find((v) => v.name === exported.name);
    if (sameName) return sameName.id;
    voicesHere.set(exported.id, exported);
    addVoices.push(exported);
    return exported.id;
  };

  // Sessions: the moved ids, and the runtime ids that stood for them on the source.
  const apply = new Map<string, ExportedSession>();
  for (const [id, session] of Object.entries(history.sessions)) {
    if (!sessions.moved.has(id)) continue;
    apply.set(id, session);
    for (const alias of session.aliases ?? []) {
      const aliased = history.sessions[alias];
      if (aliased) apply.set(alias, aliased);
    }
  }

  const touched = new Set<string>();
  const setIfMissing = (key: keyof HermesAgentsStoreShape, id: string, value: unknown) => {
    if (value === undefined || (target[key] as SessionMap | undefined)?.[id] !== undefined) return;
    (writable(key) as SessionMap)[id] = value;
    touched.add(id);
  };

  for (const [id, session] of apply) {
    if (session.meta) {
      const meta: SessionMeta = { ...session.meta };
      if ('projectId' in meta) meta.projectId = project(meta.projectId);
      if (meta.writingVoiceId) meta.writingVoiceId = voice(meta.writingVoiceId) ?? undefined;
      setIfMissing('sessionMeta', id, meta);
    }
    for (const [key, field] of SESSION_ENTRIES) setIfMissing(key, id, session[field]);
    setIfMissing(
      'sessionWritingVoiceMarks',
      id,
      session.writingVoiceMarks?.map((mark) => ({ ...mark, voiceId: voice(mark.voiceId) ?? null }))
    );
    setIfMissing(
      'promptWritingVoices',
      id,
      session.promptWritingVoices &&
        Object.fromEntries(Object.entries(session.promptWritingVoices).map(([row, voiceId]) => [row, voice(voiceId) ?? voiceId]))
    );
    for (const alias of session.aliases ?? []) {
      if (target.sessionAliases?.[alias] !== undefined) continue;
      writable('sessionAliases')[alias] = id;
      touched.add(id);
    }
  }

  // Agents and members: what this install has, after any agents were created.
  const agentsHere = new Set([BUILTIN_ASSISTANT_SLUG, ...target.agents.map((a) => a.slug)]);

  for (const [agent, sessionId] of Object.entries(history.standingDmByAgent)) {
    if (!sessionId || !apply.has(sessionId) || !agentsHere.has(agent) || target.standingDmByAgent[agent]) continue;
    writable('standingDmByAgent')[agent] = sessionId;
  }
  // Project threads (quiet start decision 9), under the project they match here. One whose project
  // has no match here stays a side chat of its agent.
  for (const [agent, byProject] of Object.entries(history.projectThreadsByAgent ?? {})) {
    if (!agentsHere.has(agent) || agent === BUILTIN_ASSISTANT_SLUG) continue;
    for (const [exportedProjectId, sessionId] of Object.entries(byProject ?? {})) {
      const projectId = project(exportedProjectId);
      if (!sessionId || !projectId || !apply.has(sessionId)) continue;
      if (target.projectThreadsByAgent?.[agent]?.[projectId]) continue;
      const threads = writable('projectThreadsByAgent');
      threads[agent] = { ...(threads[agent] ?? {}), [projectId]: sessionId };
    }
  }

  // An agent created by this import takes its writing voices from the export.
  for (const slug of input.createdAgents) {
    const exported = history.agents.find((a) => a.slug === slug);
    const index = target.agents.findIndex((a) => a.slug === slug);
    if (!exported || index < 0) continue;
    const here = target.agents[index]!;
    const next: AgentProfile = { ...here };
    if (!here.chatRepliesVoiceId && exported.chatRepliesVoiceId) next.chatRepliesVoiceId = voice(exported.chatRepliesVoiceId) ?? null;
    if (!here.draftsVoiceId && exported.draftsVoiceId) next.draftsVoiceId = voice(exported.draftsVoiceId) ?? null;
    if (next.chatRepliesVoiceId !== here.chatRepliesVoiceId || next.draftsVoiceId !== here.draftsVoiceId) {
      writable('agents')[index] = next;
    }
  }

  // Rooms: added when the id is new and the room's session moved, or Hermes never held it.
  const roomsHere = new Set(target.channels.map((c) => c.id));
  let rooms = 0;
  for (const room of history.channels) {
    if (roomsHere.has(room.id)) continue;
    if (room.sessionId && sessions.listed.has(room.sessionId) && !sessions.moved.has(room.sessionId)) continue;
    const added: ChannelRecord = { ...room, memberSlugs: room.memberSlugs.filter((slug) => agentsHere.has(slug)) };
    if ('projectId' in room) added.projectId = project(room.projectId) ?? null;
    writable('channels').push(added);
    roomsHere.add(room.id);
    rooms += 1;
    const posts = history.channelPosts[room.sessionId];
    if (posts && target.channelPosts[room.sessionId] === undefined) writable('channelPosts')[room.sessionId] = posts;
  }

  return { patch, addVoices, sessions: touched.size, rooms, projectsNotFound: [...notFound].sort() };
}
