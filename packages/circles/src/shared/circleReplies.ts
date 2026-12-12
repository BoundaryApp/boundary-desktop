import { HEX_KEY_PATTERN } from './hexKeys';
import { isRecord } from './utils';
import type { CircleMessage, CircleMessageRef } from './types';

/** The first Circle format where a chat message can carry `reply`. */
export const REPLIES_FORMAT = 3;

/** A message id: 16 to 32 lowercase hex characters. */
export const MESSAGE_ID_PATTERN = /^[0-9a-f]{16,32}$/;

export const isMessageId = (id: unknown): id is string => typeof id === 'string' && MESSAGE_ID_PATTERN.test(id);

/**
 * A `reply` as sent, checked for shape: a plain object with exactly `author` (an identity) and
 * `id` (a message id). The message it names may not exist. Null when malformed.
 */
export function cleanReply(value: unknown): CircleMessageRef | null {
  if (!isRecord(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !keys.includes('author') || !keys.includes('id')) return null;
  const { author, id } = value;
  if (typeof author !== 'string' || !HEX_KEY_PATTERN.test(author)) return null;
  if (!isMessageId(id)) return null;
  return { author, id };
}

/** Whether `message` replies to something `me` wrote. Replying to yourself doesn't count. */
export function repliesToMe(message: Pick<CircleMessage, 'reply' | 'author'>, me: string): boolean {
  return message.reply?.author === me && message.author !== me;
}
