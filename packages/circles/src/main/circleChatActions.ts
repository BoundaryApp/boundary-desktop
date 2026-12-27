/** A Circle's chat (ADR 0042): reporting what changed, and reading, posting and reacting. */
import crypto from 'hypercore-crypto';
import {
  isMessageId,
  isReactionEmoji,
  MAX_REACTIONS_PER_MESSAGE,
  REACTIONS_APP,
  REPLIES_FORMAT,
  type CircleChannel,
  type CircleChatUpdate,
  type CircleMessage,
  type CircleMessageRef,
  type CircleReadPosition,
} from '../shared';
import { channelUnread, chatChannels, findChatMessage, readChatMessages, type ChatReader } from './circleChat';
import {
  CHAT_FORMAT,
  chatPostProblem,
  cleanMentions,
  isMessageText,
  memberRecordKey,
  MENTIONS_FORMAT,
  type CircleMessageMentions,
  type CircleMessageShared,
} from './circleOps';
import {
  changedReactionRefs,
  indexReactions,
  parseReactionRecord,
  reactionRecordKey,
  type ReactionRecordValue,
} from './circleReactions';
import type { CircleRecordActions } from './circleRecordActions';
import { errorName } from './errorKind';
import type { CircleAccess, OpenCircle } from './openCircle';

/** Thrown when a post carries a reply to a Circle still on an older format. */
const REPLIES_NEED_UPDATE = 'Replies need this Circle to be updated first.';

/** Thrown when a post or edit carries mentions to a Circle still on an older format. */
const MENTIONS_NEED_UPDATE = 'Mentions need this Circle updated.';

export interface CircleChatActionsOptions {
  access: CircleAccess;
  /** Reactions are records. */
  records: CircleRecordActions;
  /** Messages in one channel of a Circle were added, changed or settled away. */
  onChat?: (update: CircleChatUpdate) => void;
  /** Whether the network is closing, when a failed scan is expected. */
  closed: () => boolean;
  log: (message: string, data?: Record<string, unknown>) => void;
}

export class CircleChatActions {
  private readonly access: CircleAccess;
  /** Per-Circle tail of queued reaction toggles; see reactMessage. */
  private readonly reactQueues = new Map<string, Promise<void>>();

  constructor(private readonly options: CircleChatActionsOptions) {
    this.access = options.access;
  }

  /** Rebuild the reaction index from the records a scan read. */
  indexReactions(circle: OpenCircle): void {
    const reactions = indexReactions(circle.records.values());
    circle.changedReactions.push(...changedReactionRefs(circle.reactions, reactions));
    circle.reactions = reactions;
  }

  /** Report chat changes since the last scan. Runs after the record scan, which holds the channels. */
  async scan(circle: OpenCircle): Promise<void> {
    if (circle.state.format < CHAT_FORMAT) return;
    let updates: CircleChatUpdate[];
    const refs = circle.changedReactions;
    circle.changedReactions = [];
    try {
      updates = await circle.chat.scan(circle.view, new Set(this.channels(circle).keys()), this.chatReader(circle), refs);
    } catch (err) {
      if (!circle.closing && !this.options.closed()) {
        // The refs were not applied; the next scan takes them again.
        circle.changedReactions.unshift(...refs);
        this.options.log('chat scan failed', { error: errorName(err) });
      }
      return;
    }
    for (const update of updates) this.options.onChat?.(update);
  }

  private channels(circle: OpenCircle): Map<string, string> {
    return chatChannels(circle.records.values());
  }

  private chatReader(circle: OpenCircle): ChatReader {
    return {
      circleKey: circle.secrets.key!,
      me: this.access.identity,
      signedLength: circle.view.core.signedLength,
      reactions: circle.reactions,
      members: new Set(circle.state.members.map((member) => member.identity)),
    };
  }

  /** A Circle with chat, and a channel it has. */
  private chatCircle(key: string, channel: string): OpenCircle {
    const circle = this.access.circle(key);
    if (circle.state.format < CHAT_FORMAT) throw new Error('This Circle doesn’t have chat.');
    if (!this.channels(circle).has(channel)) throw new Error('That channel isn’t in this Circle.');
    return circle;
  }

  /** Channels with unread counts after this device's read positions. */
  async listChannels(key: string, reads: Record<string, CircleReadPosition>, channelMentions: boolean): Promise<CircleChannel[]> {
    const circle = this.access.circle(key);
    if (circle.state.format < CHAT_FORMAT) return [];
    const channels: CircleChannel[] = [];
    for (const [id, name] of this.channels(circle)) {
      const counts = await channelUnread(circle.view, id, reads[id], {
        format: circle.state.format,
        me: this.access.identity,
        channelMentions,
        reactions: circle.reactions,
        now: Date.now(),
      });
      channels.push({ id, name, ...counts });
    }
    return channels;
  }

  async listMessages(
    key: string,
    channel: string,
    options: { before?: CircleMessageRef; limit: number }
  ): Promise<{ messages: CircleMessage[]; more: boolean }> {
    const circle = this.chatCircle(key, channel);
    return readChatMessages(circle.view, channel, options, this.chatReader(circle));
  }

  /** One message of a channel by reference, or null when this view doesn't hold it. */
  async getMessage(key: string, channel: string, ref: CircleMessageRef): Promise<CircleMessage | null> {
    const circle = this.chatCircle(key, channel);
    return isMessageId(ref.id) ? findChatMessage(circle.view, channel, ref, this.chatReader(circle)) : null;
  }

  /** Post as this user; returns the message's id. */
  async postMessage(
    key: string,
    channel: string,
    text: string,
    { shared, mentions, reply }: { shared?: CircleMessageShared; mentions?: CircleMessageMentions; reply?: CircleMessageRef } = {}
  ): Promise<string> {
    const circle = this.chatCircle(key, channel);
    if (mentions && circle.state.format < MENTIONS_FORMAT) throw new Error(MENTIONS_NEED_UPDATE);
    if (reply && circle.state.format < REPLIES_FORMAT) throw new Error(REPLIES_NEED_UPDATE);
    const op = {
      type: 'chat-post' as const,
      channel,
      id: crypto.randomBytes(16).toString('hex'),
      text,
      at: Date.now(),
      ...(shared ? { shared } : {}),
      ...(mentions ? { mentions } : {}),
      ...(reply ? { reply } : {}),
    };
    const problem = chatPostProblem(op, circle.state.format);
    if (problem === 'bad message text') throw new Error('A message needs text, up to 12 KB.');
    if (problem === 'chat operation too long') throw new Error('That message is too long.');
    if (problem) throw new Error('That message can’t be posted.');
    await this.access.append(circle, op);
    return op.id;
  }

  /** Only the author edits. */
  async editMessage(key: string, channel: string, id: string, text: string, mentions?: CircleMessageMentions): Promise<void> {
    const circle = this.chatCircle(key, channel);
    if (mentions && circle.state.format < MENTIONS_FORMAT) throw new Error(MENTIONS_NEED_UPDATE);
    if (mentions && !cleanMentions(mentions, () => true)) throw new Error('That message can’t be posted.');
    const mine = { author: this.access.identity, id };
    const message = isMessageId(id) ? await findChatMessage(circle.view, channel, mine, this.chatReader(circle)) : null;
    if (!message) throw new Error('That message isn’t yours, or isn’t here.');
    if (message.deleted) throw new Error('That message was deleted.');
    if (!isMessageText(text, Boolean(message.call))) throw new Error('A message needs text, up to 12 KB.');
    await this.access.append(circle, { type: 'chat-edit', channel, id, text, ...(mentions ? { mentions } : {}) });
  }

  /** The author or an admin deletes. */
  async deleteMessage(key: string, channel: string, author: string, id: string): Promise<void> {
    const circle = this.chatCircle(key, channel);
    const me = this.access.myMember(circle);
    if (author !== this.access.identity && me?.role !== 'admin') throw new Error('Only its author or an admin can delete a message.');
    const ref = { author, id };
    const message = isMessageId(id) ? await findChatMessage(circle.view, channel, ref, this.chatReader(circle)) : null;
    if (!message) throw new Error('That message isn’t here.');
    if (message.deleted) return;
    await this.access.append(circle, { type: 'chat-delete', channel, author, id });
  }

  /**
   * Add or take back this user's reaction. The user's reactions to one message are one `reactions`
   * record, so this reads the record as it is now, changes one emoji and writes it back whole.
   */
  async reactMessage(key: string, channel: string, ref: CircleMessageRef, emoji: string, on: boolean): Promise<void> {
    // The network process runs requests concurrently, and `circle.records` only changes in the scan
    // inside a write. One call at a time per Circle makes each read the previous call's result.
    const previous = this.reactQueues.get(key) ?? Promise.resolve();
    const run = previous.then(() => this.toggleReaction(key, channel, ref, emoji, on));
    const tail: Promise<void> = run.catch((): void => undefined);
    this.reactQueues.set(key, tail);
    void tail.then(() => {
      if (this.reactQueues.get(key) === tail) this.reactQueues.delete(key);
    });
    return run;
  }

  private async toggleReaction(key: string, channel: string, ref: CircleMessageRef, emoji: string, on: boolean): Promise<void> {
    const circle = this.chatCircle(key, channel);
    if (!isReactionEmoji(emoji)) throw new Error('That isn’t an emoji.');
    const message = isMessageId(ref.id) ? await findChatMessage(circle.view, channel, ref, this.chatReader(circle)) : null;
    if (!message) throw new Error('That message isn’t in this channel.');
    if (message.deleted) throw new Error('That message was deleted.');
    const me = this.access.requireMe(circle);
    const record = reactionRecordKey(channel, ref.author, ref.id);
    const existing = circle.records.get(memberRecordKey(this.access.identity, REACTIONS_APP, record));
    const current = (existing ? parseReactionRecord(existing)?.emoji : undefined) ?? [];
    const has = current.some((x) => x.e === emoji);
    if (on === has) return;
    if (!on) {
      const rest = current.filter((x) => x.e !== emoji);
      if (rest.length) await this.setReactions(key, channel, ref, record, me.name, rest);
      else await this.options.records.delete(key, REACTIONS_APP, 'member', record);
      return;
    }
    if (current.length >= MAX_REACTIONS_PER_MESSAGE) {
      throw new Error(`You’ve used ${MAX_REACTIONS_PER_MESSAGE} reactions on this message`);
    }
    await this.setReactions(key, channel, ref, record, me.name, [...current, { e: emoji, at: Date.now() }]);
  }

  private setReactions(
    key: string,
    channel: string,
    ref: CircleMessageRef,
    record: string,
    name: string,
    emoji: { e: string; at: number }[]
  ): Promise<void> {
    const value: ReactionRecordValue = { channel, author: ref.author, id: ref.id, name, emoji };
    return this.options.records.set(key, REACTIONS_APP, 'member', record, value, { keep: true });
  }
}
