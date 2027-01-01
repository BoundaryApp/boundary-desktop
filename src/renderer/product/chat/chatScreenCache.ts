import type { HermesChatThreadSummary } from '../../../shared/types/hermesChat';
import type { AgentProfile, DeletedAgent } from '../../../shared/types/hermesAgentTypes';
import type { ChannelRecord, HermesMentionRecord } from '../../../shared/types/hermesChannelTypes';
import type { HermesProjectRecord } from '../../../shared/types/hermesProjectTypes';
import type { ProjectAgentMembership } from '../../../shared/projectAgents';

/**
 * The chat screen's lists as they were when it last rendered. Settings, Services and
 * Resources replace the chat screen, which unmounts it; coming back seeds its state from
 * here so the rail shows the previous chats at once, and the mount refresh updates them
 * quietly. Lives for the window's lifetime only.
 */
export interface ChatScreenSnapshot {
  threads: HermesChatThreadSummary[];
  activeThreadId: string | null;
  idAliases: Record<string, string>;
  agents: AgentProfile[];
  /** Absent in a snapshot saved before agents could be deleted. */
  deletedAgents?: DeletedAgent[];
  standingDmByAgent: Record<string, string | null>;
  /** Absent in a snapshot saved before per-scope agent threads. */
  projectThreadsByAgent?: Record<string, Record<string, string | null>>;
  orchestratorSlug: string | null;
  /** Absent in a snapshot saved before main answered. */
  projectAgents?: ProjectAgentMembership | null;
  channels: ChannelRecord[];
  mentions: HermesMentionRecord[];
  projects: HermesProjectRecord[];
  activeProjectId: string | null;
}

let snapshot: ChatScreenSnapshot | null = null;

export function readChatScreenSnapshot(): ChatScreenSnapshot | null {
  return snapshot;
}

export function saveChatScreenSnapshot(next: ChatScreenSnapshot): void {
  snapshot = next;
}

/** Tests only. */
export function clearChatScreenSnapshot(): void {
  snapshot = null;
}
