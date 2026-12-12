import type { HermesConversationKind } from '../../../shared/types/hermesChat';

/** `left`: What left this chat (boundary zones decision 10). */
export type InspectorTab = 'room' | 'agent' | 'left' | 'project';

/** The open conversation's kind (ADR 0023), or null when nothing is open yet. */
export interface InspectorContext {
  kind: HermesConversationKind | null;
  hasAgent: boolean;
}

/**
 * Marlow chats get the Agent tab like any agent chat; Make channel is in the title menu (ADR 0078
 * §1). Every open conversation gets What left, before Project.
 */
export function inspectorTabsFor(ctx: InspectorContext): InspectorTab[] {
  if (ctx.kind === 'channel') return ['room', 'left', 'project'];
  if (ctx.hasAgent) return ['agent', 'left', 'project'];
  if (ctx.kind) return ['left', 'project'];
  return ['project'];
}

export function defaultInspectorTab(ctx: InspectorContext): InspectorTab {
  if (ctx.kind === 'channel') return 'room';
  if (ctx.kind === 'hermes') return 'project';
  if (ctx.hasAgent) return 'agent';
  return 'project';
}

export function conversationInspectorKey(input: {
  kind: HermesConversationKind | null;
  channelId?: string | null;
  threadId?: string | null;
  agentSlug?: string | null;
}): string {
  if (input.kind === 'channel') return `channel:${input.channelId ?? input.threadId ?? ''}`;
  if (input.kind === 'dm') return `dm:${input.agentSlug ?? ''}`;
  return `${input.kind ?? 'none'}:${input.threadId ?? ''}`;
}
