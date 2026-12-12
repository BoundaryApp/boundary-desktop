import type { IpcResult } from '../ipc/result';

/** Starting a provider sign-up run: the chat to open and the first message to send in it. */
export type StartSignupRunResult = IpcResult<{ threadId?: string; prompt?: string }>;

/**
 * What the person enters on the sheet before a run. The recipe hands these to the agent, so it
 * fills the form with them instead of asking or making values up. Only the fields the entry's
 * `profileFields` lists are set.
 */
export interface SignupProfile {
  email?: string;
  username?: string;
  fullName?: string;
}
