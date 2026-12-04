/** The quote line shown above a reply, read from the original's current record. */
import { markdownToPlainText } from '../../../../shared/markdownText';
import type { CircleMessage } from '@boundary/circles/shared';

/** A quote shows at most this many characters of the original's first line. */
const QUOTE_CHARS = 120;

/** What a reply's quote shows, and whether the original was found, deleted or can't be found. */
export interface ReplyQuote {
  text: string;
  state: 'found' | 'deleted' | 'missing';
}

/**
 * The quote of a reply's original, read from its current record (ADR 0053 §4, §5): the first
 * line of its text with Markdown removed, cut to 120 characters. `null` is an original that
 * can't be found.
 */
export function replyQuoteText(
  message: { text: string; deleted: boolean | string | null; call?: CircleMessage['call'] } | null
): ReplyQuote {
  if (!message) return { state: 'missing', text: 'Original message not available' };
  if (message.deleted) return { state: 'deleted', text: 'Original message deleted' };
  if (message.call) return { state: 'found', text: 'Call' };
  const line = markdownToPlainText(message.text)
    .split('\n')
    .map((part) => part.replace(/\s+/g, ' ').trim())
    .find(Boolean) ?? '';
  return { state: 'found', text: line.length > QUOTE_CHARS ? `${line.slice(0, QUOTE_CHARS).trimEnd()}…` : line };
}
