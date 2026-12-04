/** Typing signals in Circle channels and direct messages (ADR 0042 §8). */

/** The shortest gap between two typing signals for one conversation. */
export const TYPING_SEND_EVERY_MS = 3_000;

/** How long "typing" stays shown after the last signal: two send gaps, so it stays up while someone keeps typing. */
export const TYPING_SHOWN_MS = 2 * TYPING_SEND_EVERY_MS;
