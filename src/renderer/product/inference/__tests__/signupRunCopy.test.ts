import { describe, expect, it } from 'vitest';
import { PROVIDER_CATALOG } from '../../../../shared/providerCatalog';
import { signupRunLines } from '../signupRunCopy';

const entry = PROVIDER_CATALOG[0];

describe('signupRunLines', () => {
  it('says what a running sign-up is doing', () => {
    expect(signupRunLines(entry, { state: 'running', step: 'account_form' })).toEqual({
      text: 'The agent is signing you up: Sign-up form.',
      tone: '',
    });
    expect(signupRunLines(entry, { state: 'running' })).toEqual({
      text: 'The agent is starting the sign-up.',
      tone: '',
    });
  });

  it('asks the person for a waiting run', () => {
    expect(
      signupRunLines(entry, {
        state: 'waiting',
        step: 'verification',
        reason: 'It needs a code.',
        next: 'Send the code.',
      })
    ).toEqual({
      text: 'The agent needs you in the sign-up chat: It needs a code.',
      next: 'Send the code.',
      tone: 'warn',
    });
  });

  it('reports where a stopped run stopped', () => {
    expect(
      signupRunLines(entry, {
        state: 'stopped',
        step: 'key_page',
        reason: 'No key option.',
        next: 'Paste a key.',
      })
    ).toEqual({
      text: 'The sign-up stopped at Key page: No key option.',
      next: 'Paste a key.',
      tone: 'bad',
    });
  });

  it('says so when a run stopped without a report', () => {
    expect(signupRunLines(entry, { state: 'stopped', noReport: true })).toEqual({
      text: 'The sign-up stopped without saying why. Open the chat to see what happened.',
      tone: 'bad',
    });
    expect(
      signupRunLines(entry, {
        state: 'stopped',
        noReport: true,
        step: 'signed_in',
      }).text
    ).toBe('The sign-up stopped at Signed in without saying why. Open the chat to see what happened.');
  });

  it('says a connected run connected the key', () => {
    expect(signupRunLines(entry, { state: 'connected' })).toEqual({
      text: "The agent's sign-up connected this key.",
      tone: 'ok',
    });
  });
});
