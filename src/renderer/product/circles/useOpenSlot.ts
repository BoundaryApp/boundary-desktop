import { generalChannel, type CircleChannel, type CircleMemberView, type CircleSnapshot, type DirectConversation } from '@boundary/circles/shared';
import { directPeer, directSlot } from './circlesNavigation';
import { useDirectConversations } from './useDirectChat';

/** What a stored channel slot opens in a Circle: a channel, a direct conversation, or nothing yet. */
export interface OpenSlot {
  /** The Circle's channels, with General standing in until they are read. */
  channels: CircleChannel[];
  /** The channel the slot names, or the first one. Shown when the slot names no conversation. */
  channel: CircleChannel;
  /** The Circle's direct conversations; empty until they are read. */
  conversations: DirectConversation[];
  /** The other person in the open conversation, or null when a channel is open. */
  peer: string | null;
  /** That person as a current member; undefined once they left. */
  member: CircleMemberView | undefined;
  /** The conversation's name for them. */
  name: string;
  /** Whether the conversation has ended, because they left. */
  ended: boolean;
  /**
   * The slot names someone who isn't a member and the conversation list isn't read yet. They may
   * have left and still have a conversation, so neither it nor a channel is shown until it is read.
   */
  pending: boolean;
  /** What to report to `useCircleViewing`: the conversation, the channel, or null while pending. */
  viewing: string | null;
}

/**
 * Work out what `slot` opens in `circle` (ADR 0054 §5: a direct conversation is remembered in
 * the channel's place). Someone who left still has a conversation to read; anyone else unknown
 * falls back to the channel.
 */
export function useOpenSlot(circle: CircleSnapshot, read: CircleChannel[] | undefined, slot: string): OpenSlot {
  const channels = read?.length ? read : [generalChannel()];
  const channel = channels.find((item) => item.id === slot) ?? channels[0];
  const listed = useDirectConversations(circle.key);
  const conversations = listed ?? [];
  const asked = directPeer(slot);
  const member = asked ? circle.members.find((item) => item.identity === asked && !item.isMe) : undefined;
  const conversation = asked ? conversations.find((item) => item.peer === asked) : undefined;
  const peer = member || conversation ? asked : null;
  const pending = Boolean(asked) && !member && listed === null;
  return {
    channels,
    channel,
    conversations,
    peer,
    member,
    name: conversation?.name || member?.name || '',
    ended: conversation?.ended ?? !member,
    pending,
    viewing: pending ? null : peer ? directSlot(peer) : channel.id,
  };
}
