import type { CircleChannel } from './types';

/** Every Circle has this channel with no record (Circle chats spec, the public seam). */
export const GENERAL_CHANNEL_ID = 'general';

export const GENERAL_CHANNEL_NAME = 'General';

/** General as a channel row, for lists shown before a Circle's channels have been read. */
export const generalChannel = (): CircleChannel => ({
  id: GENERAL_CHANNEL_ID,
  name: GENERAL_CHANNEL_NAME,
  unread: 0,
  mentioned: false,
});
