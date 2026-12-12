import { slugify } from '../utils/slug';
import type { IpcResult } from '../ipc/result';

/** Built-in default agent slug — no Hermes profile; today’s single chat, named. */
export const BUILTIN_ASSISTANT_SLUG = 'assistant';

export interface AgentProfile {
  slug: string;
  displayName: string;
  /** @ handle shown in chrome (usually display name). */
  handle: string;
  role: string;
  builtIn: boolean;
  createdAt: string;
  /** Writing voice for chat replies (ADR 0056 §5); absent or null is No voice. */
  chatRepliesVoiceId?: string | null;
  /** Writing voice for drafts the agent writes for the person to use elsewhere. */
  draftsVoiceId?: string | null;
}

export type HermesAgentsListResult = IpcResult<{
  agents: AgentProfile[];
  /** Standing DM session id per agent slug (may be null if none yet). */
  standingDmByAgent: Record<string, string | null>;
  /** The Orchestrator's slug once Boundary has created or adopted it, so the rail can show it before its first DM. */
  orchestratorSlug?: string | null;
}>;

export interface HermesAgentCreatePayload {
  displayName: string;
  handle?: string;
  role: string;
  /** The whole SOUL.md, written as given; blank means build it from the name and role (ADR 0075 §5). */
  soul?: string;
}

export type HermesAgentCreateResult = IpcResult<{
  agent?: AgentProfile;
}>;

export interface HermesAgentUpdatePayload {
  slug: string;
  displayName: string;
  handle?: string;
  role: string;
}

export type HermesAgentUpdateResult = IpcResult<{
  agent?: AgentProfile;
  /** SOUL.md had been edited by hand, so the new name and role weren't written into it. */
  soulKept?: boolean;
  /** Saved, but Hermes didn't take the change; or why nothing was saved. */
  error?: string;
}>;

export interface HermesAgentSoulPayload {
  slug: string;
}

export type HermesAgentSoulResult = IpcResult<{
  excerpt?: string | null;
  canOpen?: boolean;
}>;

/** An agent's whole SOUL.md, for the soul sheet (ADR 0075 §4). */
export type HermesAgentSoulTextResult = IpcResult<{
  text?: string;
  /** sha256 of the file's text; '' when there is no file. Sent back on save to catch a change. */
  hash?: string;
  /** No SOUL.md, so Hermes uses its stock identity. */
  missing?: boolean;
  /** The soul may still hold rules that now come from the app's skill. */
  legacyRules?: boolean;
}>;

export interface HermesAgentSaveSoulPayload {
  slug: string;
  text: string;
  /** The hash the text was read with. */
  baseHash: string;
  /** Save even though the file changed since. */
  force?: boolean;
}

export type HermesAgentSaveSoulResult = IpcResult<{
  /** The saved file's hash. */
  hash?: string;
  /** The file changed since `baseHash`; nothing was written. */
  conflict?: true;
}>;

/** Proposed agent card from a fenced agent-draft block (0008 draft-from-chat). */
export interface AgentDraftProposal {
  displayName: string;
  handle: string;
  role: string;
  /** The whole SOUL.md after a `soul:` line (ADR 0075 §5); absent means build it from the role. */
  soul?: string;
}

/** A proposed soul for an existing agent, from a fenced soul-draft block (ADR 0075 §6). */
export interface SoulDraftProposal {
  /** The `agent:` line's handle without `@`; null means the agent that wrote it. */
  agentHandle: string | null;
  soul: string;
}

/** Slugify a display name into a Hermes profile name (a-z, 0-9, _, -). */
export function agentSlugFromDisplayName(displayName: string): string {
  return slugify(displayName, { max: 48, fallback: 'agent' });
}
