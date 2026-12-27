import type { CatalogEntry } from '../../../shared/providerCatalog';
import { SIGNUP_STEP_LABELS, type SignupRunView } from '../../../shared/providerSignupRuns';

export interface SignupRunLines {
  text: string;
  next?: string;
  tone: 'ok' | 'warn' | 'bad' | '';
}

/** The card's lines for a run. The reason and next text come from the agent and stay plain strings. */
export function signupRunLines(_entry: CatalogEntry, view: SignupRunView): SignupRunLines {
  switch (view.state) {
    case 'connected':
      return { text: "The agent's sign-up connected this key.", tone: 'ok' };
    case 'unsent':
      return { text: "The sign-up request wasn't sent.", tone: 'warn' };
    case 'running':
      return {
        text: view.step
          ? `The agent is signing you up: ${SIGNUP_STEP_LABELS[view.step]}.`
          : 'The agent is starting the sign-up.',
        tone: '',
      };
    case 'waiting':
      return {
        text: `The agent needs you in the sign-up chat: ${view.reason}`,
        next: view.next,
        tone: 'warn',
      };
    case 'stopped':
      if ('noReport' in view) {
        const at = view.step ? ` at ${SIGNUP_STEP_LABELS[view.step]}` : '';
        return {
          text: `The sign-up stopped${at} without saying why. Open the chat to see what happened.`,
          tone: 'bad',
        };
      }
      return {
        text: `The sign-up stopped at ${SIGNUP_STEP_LABELS[view.step]}: ${view.reason}`,
        next: view.next,
        tone: 'bad',
      };
  }
}
