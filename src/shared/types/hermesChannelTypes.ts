import { slugify } from '../utils/slug';
import type { IpcResult } from '../ipc/result';
import type { HermesChatDelivery, HermesChatThreadSummary, HermesLastOpened } from './hermesChat';

/** Local-first room: shared transcript + explicit member list (0008). */
export interface ChannelRecord {
  id: string;
  slug: string;
  title: string;
  sessionId: string;
  memberSlugs: string[];
  createdAt: string;
  updatedAt: string;
  /** The project the room belongs to; null or absent is No project (ADR 0024). */
  projectId?: string | null;
}

/**
 * One @ you sent an agent in a room, with that agent's reply (ADR 0023 §6). Built from the
 * room's posts and Hermes's transcript; nothing new is stored but a cache. Channels only.
 */
export interface HermesMentionRecord {
  /** Post id + agent slug: one record per mentioned agent. */
  id: string;
  channelId: string;
  channelSlug: string;
  /** The room's stored session id. */
  sessionId: string;
  agentSlug: string;
  /** Your message, as sent. */
  text: string;
  /** When you sent it (ISO). */
  at: string;
  /** `replied` once the agent answered; `waiting` until then. "Replied later" is future (0009). */
  status: 'replied' | 'waiting';
  reply?: { text: string; at: string };
  /** The reply arrived after Mentions was last opened. */
  unseen: boolean;
}

export type HermesMentionsListResult = IpcResult<{
  mentions: HermesMentionRecord[];
}>;

/** Local-first channel user line. Lives in the room overlay until a gateway append exists. */
export interface ChannelPostRecord {
  id: string;
  content: string;
  createdAt: string;
  delivery: HermesChatDelivery;
  /** Set when this post was included in a later wake prompt. */
  consumedAt?: string | null;
  /** Assistant turns that followed this wake (for history interleave). */
  assistantCount?: number;
}

export type HermesChannelsListResult = IpcResult<{
  channels: ChannelRecord[];
  lastOpened?: HermesLastOpened | null;
}>;

export interface HermesChannelCreatePayload {
  title: string;
  slug?: string;
  /** Initial member agent slugs. */
  memberSlugs?: string[];
  /** The project the room starts in (the rail's project); null for No project. */
  projectId?: string | null;
}

export type HermesChannelCreateResult = IpcResult<{
  channel?: ChannelRecord;
  thread?: HermesChatThreadSummary;
}>;

export interface HermesChannelAddMemberPayload {
  channelId: string;
  agentSlug: string;
}

export type HermesChannelAddMemberResult = IpcResult<{ channel?: ChannelRecord }>;

export interface HermesChannelRenamePayload {
  channelId: string;
  /** The new name; a leading # is dropped. */
  title: string;
  /** Defaults to one made from the name; kept unique among rooms. */
  slug?: string;
}

export type HermesChannelRenameResult = HermesChannelAddMemberResult;

export interface HermesChannelDeletePayload {
  channelId: string;
}

export type HermesChannelDeleteResult = IpcResult<{
  /** The room's sessions, now Hermes chats in its project. */
  sessionIds?: string[];
  /** The project they were filed in, or null for No project. */
  projectId?: string | null;
}>;

export interface HermesMakeChannelFromChatPayload {
  sessionId: string;
  title: string;
  slug?: string;
  memberSlugs?: string[];
}

export type HermesMakeChannelFromChatResult = HermesChannelCreateResult;

/** Slugify a channel name (a-z, 0-9, _, -); a name with none of those becomes `channel`. */
export function channelSlugFromTitle(title: string): string {
  return slugify(title, { max: 48, fallback: 'channel' });
}
