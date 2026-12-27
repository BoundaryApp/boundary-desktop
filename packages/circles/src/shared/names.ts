/**
 * The name rule Circles share: a Circle, agent, folder or member name, and the name a member
 * signs reactions with. Autobase apply checks names against this (ADR 0038), so it may not
 * change what it accepts.
 */

/** The longest name, in UTF-16 code units. */
export const MAX_NAME_LENGTH = 80;

/**
 * The longest channel name `addCircleChannel` accepts and `chatChannels` shows. Kept apart from
 * `MAX_NAME_LENGTH` (BD-0294): channel names are checked on their own path.
 */
export const MAX_CHANNEL_NAME = 80;

/** A string that isn't blank after trimming and is at most `MAX_NAME_LENGTH` long, untrimmed. */
export const isName = (name: unknown): name is string =>
  typeof name === 'string' && name.trim().length > 0 && name.length <= MAX_NAME_LENGTH;
