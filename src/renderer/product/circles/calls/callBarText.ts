import type { Missed } from './callService';

/** The call bar's status while it rings the other person. */
export const callingText = (name: string): string => `Calling ${name}…`;

/** The call bar's status after a call that went unanswered. */
export const MISSED_TEXT: Record<Missed['reason'], (name: string) => string> = {
  'no-answer': () => 'No answer',
  busy: (name) => `${name} is in another call`,
  declined: (name) => `${name} declined`,
};
