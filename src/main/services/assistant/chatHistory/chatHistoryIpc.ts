import { app, dialog, shell } from 'electron';
import type { ChatHistoryImportChoices } from '../../../../shared/types/chatHistory';
import { BUILTIN_ASSISTANT_SLUG } from '../../../../shared/types/hermesChat';
import { handle, handleResult } from '../../../ipc';
import { persistDebugLog } from '../../../persistDebugLog';
import { dialogStartFolder, rememberDialogPick } from '../../dialogFolders';
import { getStackFiles } from '../../stackHost/activeStack';
import { hasStackCapability } from '../../stackHost/capabilities';
import { broadcast } from '../../windows';
import { getAssistantStackAccess } from '../AssistantStackService';
import { stackMode } from '../localStackMode';
import { createHermesAgentFromExport } from '../hermes/hermesAgents';
import { listStoredAgents, readHermesAgentStoreSnapshot, writeHermesAgentStoreKeys } from '../hermes/hermesAgentStore';
import { listStoredHermesProjects } from '../hermes/hermesProjectStore';
import { broadcastSessionsChanged } from '../hermes/hermesSessionsChanged';
import { listWritingVoiceRecords, upsertWritingVoiceRecord } from '../writingVoices/writingVoiceStore';
import { DEFAULT_PROFILE } from './boundaryHistory';
import { createChatHistoryMover } from './chatHistoryExport';

/** ADR 0070 §13: the export folder would be on the other computer. */
const CHAT_HISTORY_REMOTE_TEXT =
  'Your agent runs on another computer, so chat history can’t be exported or imported from here yet.';

const mover = createChatHistoryMover({
  commands: () => getAssistantStackAccess(),
  files: getStackFiles,
  readStore: readHermesAgentStoreSnapshot,
  writeStore: writeHermesAgentStoreKeys,
  addWritingVoice: upsertWritingVoiceRecord,
  // The folders `sessions.sh import` reads as this install's profiles (`sessions_move.py profiles`).
  listProfiles: async () => ((await getStackFiles().list('data', 'hermes/profiles')) ?? []).filter((name) => !name.startsWith('.')),
  createAgent: async (agent) => {
    const outcome = await createHermesAgentFromExport(agent, agent.soul);
    return outcome.kind === 'created' ? { kind: 'created' } : outcome;
  },
  listProjects: listStoredHermesProjects,
  listWritingVoices: listWritingVoiceRecords,
  profileLabel: (profile) => {
    const slug = profile === DEFAULT_PROFILE ? BUILTIN_ASSISTANT_SLUG : profile;
    return listStoredAgents().find((a) => a.slug === slug)?.displayName ?? null;
  },
  appVersion: () => app.getVersion(),
  source: () => ({ stack: stackMode().kind }),
  // Only a host on another computer lacks host folders (ADR 0062 §4).
  unavailable: () => (hasStackCapability('hostFolders') ? null : CHAT_HISTORY_REMOTE_TEXT),
  now: () => new Date(),
  log: (message, data) => persistDebugLog('history-move', message, data),
  onChange: (state) => broadcast('chat-history:changed', state),
  onImported: broadcastSessionsChanged,
});

const running = () => {
  const phase = mover.status().state.phase;
  return phase === 'exporting' || phase === 'importing';
};

/** Why a history action can't start now, or null. */
const refusal = (): string | null => mover.status().unavailable ?? (running() ? 'Chat history is already being exported or imported.' : null);

/** A folder from the open dialog, or null when it was closed without a choice. */
async function pickFolder(options: Pick<Electron.OpenDialogOptions, 'title' | 'buttonLabel' | 'message' | 'properties'>): Promise<string | null> {
  const picked = await dialog.showOpenDialog({ ...options, defaultPath: dialogStartFolder() });
  const folder = picked.filePaths[0];
  if (picked.canceled || !folder) return null;
  rememberDialogPick(folder);
  return folder;
}

export function registerChatHistoryHandlers(): void {
  handle('chat-history:status', async () => mover.status());
  handleResult('chat-history:export', async () => {
    const refused = refusal();
    if (refused) return { success: false as const, error: refused };
    const parent = await pickFolder({
      title: 'Choose where to save chat history',
      buttonLabel: 'Export here',
      message: 'Boundary makes a new folder here holding your chats.',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (!parent) return { success: true as const, started: false };
    void mover.exportTo(parent);
    return { success: true as const, started: true };
  });
  handleResult('chat-history:import', async () => {
    const refused = refusal();
    if (refused) return { success: false as const, error: refused };
    const folder = await pickFolder({
      title: 'Choose a chat history export',
      buttonLabel: 'Import',
      message: 'Choose the folder Export history made. Chats already here are left as they are.',
      properties: ['openDirectory'],
    });
    if (!folder) return { success: true as const, started: false };
    // The review is quick: it reads manifest.json and boundary.json and lists this install's profiles.
    await mover.review(folder);
    return { success: true as const, started: true };
  });
  handleResult('chat-history:import-start', async (_event, choices: ChatHistoryImportChoices) => {
    const refused = refusal();
    if (refused) return { success: false as const, error: refused };
    if (mover.status().state.phase !== 'review') return { success: false as const, error: 'There’s no import to start.' };
    const createAgents = Array.isArray(choices?.createAgents) ? choices.createAgents.filter((s): s is string => typeof s === 'string') : [];
    // Only the folder the review read, never a path the renderer names.
    void mover.importReviewed(createAgents);
    return { success: true as const, started: true };
  });
  handle('chat-history:close-review', async () => mover.closeReview());
  handleResult('chat-history:import-again', async () => {
    const refused = refusal();
    if (refused) return { success: false as const, error: refused };
    // Only the folder the last import used, never a path the renderer names.
    const state = mover.status().state;
    if (state.phase !== 'imported') return { success: false as const, error: 'There’s no import to run again.' };
    // Reviewed again, so an agent left uncreated can be created this time (ADR 0070 §6).
    await mover.review(state.folder);
    return { success: true as const, started: true };
  });
  handle('chat-history:cancel', async () => mover.cancel());
  handleResult('chat-history:reveal', async (_event, folder: string) => {
    const state = mover.status().state;
    // Only the folder this export made, never a path the renderer names.
    if (state.phase !== 'exported' || state.folder !== folder) return { success: false, error: 'That folder isn’t the last export.' };
    shell.showItemInFolder(folder);
    return { success: true };
  });
}
