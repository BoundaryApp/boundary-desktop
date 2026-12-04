import fs from 'node:fs';
import path from 'node:path';
import type {
  ChatHistoryImportCount,
  ChatHistoryProfileCount,
  ChatHistoryReapplied,
  ChatHistoryReviewProfile,
  ChatHistoryState,
  ChatHistoryStatus,
} from '../../../../shared/types/chatHistory';
import type { HermesProjectRecord } from '../../../../shared/types/hermesChat';
import type { WritingVoiceRecord } from '../../../../shared/types/writingVoices';
import type { StackCommands, StackFiles } from '../../stackHost/types';
import { readSoulFile } from '../hermes/agentSoul';
import type { HermesAgentsStoreShape } from '../hermes/hermesAgentStore';
import {
  BOUNDARY_HISTORY_FILE,
  buildBoundaryHistory,
  DEFAULT_PROFILE,
  type BoundaryHistoryFile,
  type ExportedAgent,
} from './boundaryHistory';
import {
  checkExportFolder,
  importCount,
  importFailureText,
  importLogData,
  readBoundaryHistoryFile,
  type BoundaryFileRead,
} from './chatHistoryImport';
import { movedSessions, reapplyBoundaryHistory } from './reapplyHistory';
import { runSessionsExport, type SessionsExportOutcome } from './sessionsExport';
import { runSessionsImport, type SessionsImportProfileLine } from './sessionsImport';
import { exportVoiceFolders, restoreVoiceFolder } from './voiceFolders';

// Export history… and Import history… (ADR 0070 §2–11). An export is one folder holding the
// stack's export and Boundary's `boundary.json`. An import reviews such a folder, creates the
// agents the person chose, runs the stack's import and reapplies `boundary.json` to the sessions
// it moved. One history action runs at a time. Cancel stops the script; a cancelled export's folder
// is deleted, and an import never changes or deletes its folder. Logs carry counts, profile names
// and session ids only.

export interface ChatHistoryDeps {
  commands: () => Pick<StackCommands, 'runScript' | 'scriptEnv'>;
  files: () => StackFiles;
  readStore: () => HermesAgentsStoreShape;
  /** Writes whole store keys; called right after `readStore`, with nothing awaited between. */
  writeStore: (patch: Partial<HermesAgentsStoreShape>) => void;
  addWritingVoice: (record: WritingVoiceRecord) => void;
  /** The Hermes profiles this install has besides `default`. */
  listProfiles: () => Promise<string[]>;
  /** Creates an exported agent under its own slug, with its SOUL.md (ADR 0070 §6). */
  createAgent: (agent: ExportedAgent) => Promise<CreateAgentOutcome>;
  listProjects: () => HermesProjectRecord[];
  listWritingVoices: () => WritingVoiceRecord[];
  /** The agent's name for a profile, or null when Boundary has no record of it. */
  profileLabel: (profile: string) => string | null;
  appVersion: () => string;
  source: () => BoundaryHistoryFile['source'];
  /** Why history can't move on this stack host, or null. */
  unavailable: () => string | null;
  now: () => Date;
  log: (message: string, data: Record<string, unknown>) => void;
  onChange: (state: ChatHistoryState) => void;
  /** Tells every window to list chats again once an import has run (ADR 0070 §9). */
  onImported: () => void;
  /** Extra environment for the script, for the `test:stack` case. */
  scriptEnv?: NodeJS.ProcessEnv;
}

export type CreateAgentOutcome = { kind: 'created' } | { kind: 'exists' } | { kind: 'failed'; error: string };

/** `Boundary history 2026-11-20`, in local time. */
export function exportFolderName(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `Boundary history ${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** Makes a new folder in `parent` (mode 0700), adding ` 2`, ` 3`… when the name is taken. */
async function makeExportFolder(parent: string, name: string): Promise<string> {
  for (let n = 1; ; n += 1) {
    const folder = path.join(parent, n === 1 ? name : `${name} ${n}`);
    try {
      await fs.promises.mkdir(folder, { mode: 0o700 });
      return folder;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || n >= 100) throw e;
    }
  }
}

/** What the panel says for a failed export. */
function exportFailureText(outcome: Extract<SessionsExportOutcome, { kind: 'failed' }>): string {
  if (outcome.error === 'hermes_not_running') {
    return 'The agent isn’t running, so its chats can’t be read. Start it and try again.';
  }
  return outcome.message ? `The export failed (${outcome.error}): ${outcome.message}` : `The export failed (${outcome.error}).`;
}

export interface ChatHistoryMover {
  status(): ChatHistoryStatus;
  /**
   * Starts an export into a new folder in `parent`. Resolves once the run has ended; `false`
   * when another history action was already running or history can't move here.
   */
  exportTo(parent: string): Promise<boolean>;
  /**
   * Reads the export in `folder` and shows the review (ADR 0070 §5). `false` when another
   * history action was already running or history can't move here.
   */
  review(folder: string): Promise<boolean>;
  /**
   * Imports the reviewed folder, first creating the agents named in `createAgents` that the
   * review offered. Resolves once the run has ended; `false` when there is no review to act on.
   */
  importReviewed(createAgents: string[]): Promise<boolean>;
  /** Closes the review without importing. */
  closeReview(): void;
  /**
   * Imports the export in `folder` again, with no review and no agents created. Resolves once
   * the run has ended; `false` when another history action was already running or history can't
   * move here.
   */
  importFrom(folder: string): Promise<boolean>;
  /** Stops the running action. True when one was running. */
  cancel(): boolean;
}

/** Why a voice added by an import isn't ready: the export had no samples or guide for it. */
export const VOICE_FOLDER_MISSING = "The export didn't include this voice's samples. Add samples to calibrate it again.";

export function createChatHistoryMover(deps: ChatHistoryDeps): ChatHistoryMover {
  let state: ChatHistoryState = { phase: 'idle' };
  let running: AbortController | null = null;

  const set = (next: ChatHistoryState) => {
    state = next;
    deps.onChange(next);
  };
  const counted = (lines: { profile: string; sessions: number; messages: number }[]): ChatHistoryProfileCount[] =>
    lines.map((l) => ({ ...l, label: deps.profileLabel(l.profile) }));

  const writeBoundaryFile = async (
    folder: string
  ): Promise<{ agents: number; sessions: number; soulsMissing: number; voices: number; voicesMissing: number }> => {
    const store = deps.readStore();
    const files = deps.files();
    const souls: Record<string, string | null> = {};
    for (const agent of store.agents ?? []) souls[agent.slug] = await readSoulFile(files, agent.slug);
    const history = buildBoundaryHistory({
      store,
      souls,
      projects: deps.listProjects(),
      writingVoices: deps.listWritingVoices(),
      appVersion: deps.appVersion(),
      source: deps.source(),
      now: deps.now(),
    });
    await fs.promises.writeFile(path.join(folder, BOUNDARY_HISTORY_FILE), `${JSON.stringify(history, null, 2)}\n`, {
      mode: 0o600,
      flag: 'wx',
    });
    const voices = await exportVoiceFolders(files, folder, history.writingVoices);
    return {
      agents: history.agents.length,
      sessions: Object.keys(history.sessions).length,
      soulsMissing: Object.values(souls).filter((s) => s === null).length,
      voices: voices.copied,
      voicesMissing: voices.missing,
    };
  };

  const removeFolder = async (folder: string) => {
    try {
      await fs.promises.rm(folder, { recursive: true, force: true });
    } catch (e) {
      deps.log('export folder not removed', { error: (e as NodeJS.ErrnoException).code ?? 'unknown' });
    }
  };

  const exportTo = async (parent: string): Promise<boolean> => {
    if (running || deps.unavailable()) return false;
    const controller = new AbortController();
    running = controller;
    let folder: string | null = null;
    try {
      folder = await makeExportFolder(parent, exportFolderName(deps.now()));
      const shown: ChatHistoryProfileCount[] = [];
      set({ phase: 'exporting', folder, profiles: [], cancelling: false });
      deps.log('export started', {});
      const outcome = await runSessionsExport({
        commands: deps.commands(),
        dest: folder,
        signal: controller.signal,
        env: deps.scriptEnv,
        onProfile: (line) => {
          shown.push(...counted([line]));
          deps.log('export profile', { profile: line.profile, sessions: line.sessions, messages: line.messages });
          if (state.phase === 'exporting') set({ ...state, profiles: [...shown] });
        },
      });
      if (outcome.kind === 'done' && !controller.signal.aborted) {
        const written = await writeBoundaryFile(folder);
        if (!controller.signal.aborted) {
          deps.log('export done', {
            profiles: outcome.profiles.length,
            sessions: outcome.sessions,
            messages: outcome.messages,
            boundarySessions: written.sessions,
            agents: written.agents,
            soulsMissing: written.soulsMissing,
            voices: written.voices,
            voicesMissing: written.voicesMissing,
          });
          set({
            phase: 'exported',
            folder,
            profiles: counted(outcome.profiles),
            sessions: outcome.sessions,
            messages: outcome.messages,
          });
          return true;
        }
      }
      await removeFolder(folder);
      if (outcome.kind === 'failed') {
        deps.log('export failed', { error: outcome.error });
        set({ phase: 'failed', error: exportFailureText(outcome) });
      } else {
        deps.log('export cancelled', {});
        set({ phase: 'cancelled', action: 'export' });
      }
      return true;
    } catch (e) {
      if (folder) await removeFolder(folder);
      const code = (e as NodeJS.ErrnoException).code;
      deps.log('export failed', { error: code ?? 'exception' });
      set({ phase: 'failed', error: `The export failed: ${e instanceof Error ? e.message : String(e)}` });
      return true;
    } finally {
      running = null;
    }
  };

  /** The `boundary.json` read for the review on show, so the import uses the same one. */
  let reviewed: { folder: string; read: BoundaryFileRead } | null = null;

  /** The folder's manifest profiles, or null after showing why it isn't an export. */
  const exportProfiles = async (folder: string) => {
    const manifest = await checkExportFolder(folder);
    if (manifest.kind === 'ok') return manifest.profiles;
    deps.log('import refused', { reason: 'not_an_export' });
    set({ phase: 'failed', error: manifest.error });
    return null;
  };

  const review = async (folder: string): Promise<boolean> => {
    if (running || deps.unavailable()) return false;
    const manifestProfiles = await exportProfiles(folder);
    if (!manifestProfiles) return true;
    const read = await readBoundaryHistoryFile(folder);
    const history = read.kind === 'ok' ? read.history : null;
    let here: Set<string>;
    try {
      here = new Set([DEFAULT_PROFILE, ...(await deps.listProfiles())]);
    } catch (e) {
      deps.log('import refused', { reason: 'profiles_unreadable', error: (e as NodeJS.ErrnoException).code ?? 'exception' });
      set({ phase: 'failed', error: `This install’s agents couldn’t be read: ${e instanceof Error ? e.message : String(e)}` });
      return true;
    }
    const profiles: ChatHistoryReviewProfile[] = manifestProfiles.map((p): ChatHistoryReviewProfile => {
      if (here.has(p.name)) return { profile: p.name, label: deps.profileLabel(p.name), sessions: p.sessions, here: true, create: null };
      const agent = history?.agents.find((a) => a.slug === p.name && !a.builtIn);
      return {
        profile: p.name,
        label: agent?.displayName ?? null,
        sessions: p.sessions,
        here: false,
        create: agent ? { displayName: agent.displayName, role: agent.role } : null,
      };
    });
    if (running) return false;
    reviewed = { folder, read };
    deps.log('import review', {
      profiles: profiles.length,
      missing: profiles.filter((p) => !p.here).map((p) => p.profile),
      boundaryFile: read.kind,
    });
    set({ phase: 'review', folder, profiles, boundaryFile: read.kind });
    return true;
  };

  /** Creates the chosen agents one by one. Stops early when cancelled. */
  const createAgents = async (history: BoundaryHistoryFile, slugs: string[], signal: AbortSignal) => {
    const created: string[] = [];
    const createdNames: string[] = [];
    const notCreated: { name: string; error: string }[] = [];
    for (const slug of slugs) {
      if (signal.aborted) break;
      const agent = history.agents.find((a) => a.slug === slug);
      if (!agent) continue;
      let outcome: CreateAgentOutcome;
      try {
        outcome = await deps.createAgent(agent);
      } catch (e) {
        outcome = { kind: 'failed', error: e instanceof Error ? e.message : String(e) };
      }
      deps.log('import agent', { profile: slug, outcome: outcome.kind });
      if (outcome.kind === 'created') {
        created.push(slug);
        createdNames.push(agent.displayName);
      } else if (outcome.kind === 'failed') {
        notCreated.push({ name: agent.displayName, error: outcome.error });
      }
    }
    return { created, createdNames, notCreated };
  };

  /**
   * Reapplies `boundary.json` to the moved sessions. Synchronous from reading the agent store to
   * writing it; the writing voices it adds come back to {@link addVoices}.
   */
  const reapply = (
    history: BoundaryHistoryFile,
    lines: SessionsImportProfileLine[],
    createdAgents: string[]
  ): { reapplied: ChatHistoryReapplied; addVoices: WritingVoiceRecord[] } => {
    const result = reapplyBoundaryHistory({
      target: deps.readStore(),
      history,
      sessions: movedSessions(lines, history),
      projects: deps.listProjects(),
      voices: deps.listWritingVoices(),
      createdAgents,
    });
    deps.writeStore(result.patch);
    const reapplied = {
      sessions: result.sessions,
      rooms: result.rooms,
      writingVoices: result.addVoices.length,
      projectsNotFound: result.projectsNotFound,
    };
    deps.log('import reapplied', {
      sessions: reapplied.sessions,
      rooms: reapplied.rooms,
      writingVoices: reapplied.writingVoices,
      projectsNotFound: reapplied.projectsNotFound.length,
      keys: Object.keys(result.patch),
    });
    return { reapplied, addVoices: result.addVoices };
  };

  /**
   * Puts each added voice's folder back from the export, then adds its record. A voice whose
   * folder the export doesn't have is added as not calibrated, since it has no guide here.
   */
  const addVoices = async (folder: string, voices: WritingVoiceRecord[]) => {
    for (const voice of voices) {
      let folderOutcome: string;
      try {
        folderOutcome = await restoreVoiceFolder(deps.files(), folder, voice.id);
      } catch (e) {
        folderOutcome = `failed: ${(e as NodeJS.ErrnoException).code ?? 'exception'}`;
      }
      deps.log('import voice', { voice: voice.id, folder: folderOutcome });
      deps.addWritingVoice(
        folderOutcome === 'copied' || folderOutcome === 'exists'
          ? voice
          : { ...voice, status: 'not-calibrated', calibratedAt: null, lastError: VOICE_FOLDER_MISSING }
      );
    }
  };

  const runImport = async (folder: string, read: BoundaryFileRead, chosen: string[]): Promise<boolean> => {
    // Reading the folder was awaited, so another action may have started meanwhile.
    if (running) return false;
    const controller = new AbortController();
    running = controller;
    const history = read.kind === 'ok' ? read.history : null;
    try {
      const shown: ChatHistoryImportCount[] = [];
      const lines: SessionsImportProfileLine[] = [];
      set({ phase: 'importing', folder, profiles: [], cancelling: false });
      deps.log('import started', { boundaryFile: read.kind, createAgents: chosen.length });
      const agents = history
        ? await createAgents(history, chosen, controller.signal)
        : { created: [], createdNames: [], notCreated: [] };
      let olderStack = false;
      const outcome = controller.signal.aborted
        ? ({ kind: 'cancelled' } as const)
        : await runSessionsImport({
            commands: deps.commands(),
            from: folder,
            signal: controller.signal,
            env: deps.scriptEnv,
            onProfile: (line) => {
              if (line.status === 'imported' && !line.complete) olderStack = true;
              lines.push(line);
              shown.push(importCount(line, deps.profileLabel(line.profile)));
              deps.log('import profile', importLogData(line));
              if (state.phase === 'importing') set({ ...state, profiles: [...shown] });
            },
          });
      // Sessions from the lines that arrived are in the store whatever ended the run, so they get
      // Boundary's records, and the chat list is fetched again.
      let reapplied: ChatHistoryReapplied | null = null;
      if (history && lines.length) {
        const applied = reapply(history, lines, agents.created);
        reapplied = applied.reapplied;
        await addVoices(folder, applied.addVoices);
      }
      if (lines.length || agents.created.length) deps.onImported();
      if (outcome.kind === 'done') {
        deps.log('import done', {
          profiles: outcome.profiles.length,
          imported: shown.reduce((n, p) => n + p.imported, 0),
          failed: shown.reduce((n, p) => n + p.failed, 0),
          missing: shown.filter((p) => p.missing).length,
          agentsCreated: agents.created.length,
          olderStack,
        });
        set({
          phase: 'imported',
          folder,
          profiles: shown,
          olderStack,
          agentsCreated: agents.createdNames,
          agentsNotCreated: agents.notCreated,
          reapplied,
        });
      } else if (outcome.kind === 'failed') {
        deps.log('import failed', { error: outcome.error });
        set({ phase: 'failed', error: importFailureText(outcome) });
      } else {
        deps.log('import cancelled', { profilesDone: shown.length });
        set({ phase: 'cancelled', action: 'import' });
      }
      return true;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      deps.log('import failed', { error: code ?? 'exception' });
      set({ phase: 'failed', error: `The import failed: ${e instanceof Error ? e.message : String(e)}` });
      return true;
    } finally {
      running = null;
    }
  };

  const importReviewed = async (createAgents: string[]): Promise<boolean> => {
    if (running || deps.unavailable() || state.phase !== 'review' || reviewed?.folder !== state.folder) return false;
    const offered = new Set(state.profiles.filter((p) => p.create).map((p) => p.profile));
    const { folder, read } = reviewed;
    reviewed = null;
    return runImport(folder, read, [...new Set(createAgents)].filter((slug) => offered.has(slug)));
  };

  const importFrom = async (folder: string): Promise<boolean> => {
    if (running || deps.unavailable()) return false;
    if (!(await exportProfiles(folder))) return true;
    return runImport(folder, await readBoundaryHistoryFile(folder), []);
  };

  return {
    status: () => ({ state, unavailable: deps.unavailable() }),
    exportTo,
    review,
    importReviewed,
    closeReview: () => {
      if (state.phase !== 'review') return;
      reviewed = null;
      set({ phase: 'idle' });
    },
    importFrom,
    cancel: () => {
      if (!running) return false;
      running.abort();
      if (state.phase === 'exporting' || state.phase === 'importing') set({ ...state, cancelling: true });
      return true;
    },
  };
}
