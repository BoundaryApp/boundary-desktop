import type { CatalogEntry, KnownStop } from './providerCatalog';
import { personFields, PROFILE_KEYS, PROFILE_LABELS } from './providerSignupProfile';
import type { SignupProfile } from './types/providerSignup';

const STOP_REASONS: Record<KnownStop, string> = {
  captcha: 'the site shows a CAPTCHA',
  phone: 'the site asks for a phone number',
  payment: 'the site asks for payment details or credits',
  'third-party-sign-in-only': 'the site only offers sign-in through another service',
};

/**
 * The first message of a provider sign-up run (`runId` is the id the agent reports under), in the person's voice to the agent. The
 * `browser-signup` skill owns the order of steps; this adds what the skill leaves to the caller.
 * `profile` holds what the person entered on the sheet, already checked by `checkSignupProfile`.
 */
export function signupRecipe(entry: CatalogEntry, runId: string, profile: SignupProfile = {}): string {
  const { signup, apiKey } = entry;
  const lines: string[] = [];

  lines.push(
    `Sign me up for ${entry.displayName} and get an API key. Follow the browser-signup skill for the steps.`,
    '',
    `Sign-up page: ${signup.url}`,
    signup.identity === 'email-password'
      ? 'The account uses an email address and a password.'
      : 'The account is created through another service, not an email address and password.',
    'Never ask me for a password. Use browser_vault create_login, which makes one and keeps it in the vault.',
  );

  const given = personFields(entry).flatMap((field) => {
    const value = profile[PROFILE_KEYS[field]];
    return value ? [`- ${PROFILE_LABELS[field]}: ${value}`] : [];
  });
  if (given.length > 0) {
    lines.push('', 'Use these on the sign-up form. Do not ask me for them again:', ...given);
  }
  lines.push(
    '',
    'Leave optional fields empty. Never make up a value for a field about me. If the form requires something not given here, ask me in the chat.',
  );

  const terms = signup.terms ?? [];
  if (terms.length > 0) {
    lines.push(
      '',
      `I accept ${entry.displayName}'s ${terms.map((doc) => `${doc.label} (${doc.url})`).join(' and ')}. Tick the box that agrees to them.`,
      'Do not accept any other terms, consent or marketing box. If the form needs one, stop and ask me.',
    );
  }

  if (signup.verification === 'email-code') {
    lines.push('', 'The site emails a verification code. Use browser_vault enter_code, and I type the code into its prompt.');
  } else if (signup.verification === 'email-link') {
    lines.push(
      '',
      'The site emails a verification link. Ask me to open the link, and tell you when it is done.',
    );
  }

  if (entry.knownStops.length > 0) {
    lines.push('', 'Stop and tell me if any of these happen:');
    for (const stop of entry.knownStops) lines.push(`- ${STOP_REASONS[stop]}`);
  }

  lines.push(
    '',
    `After sign-up, open ${apiKey.pageUrl} and create an API key. Look for: ${apiKey.hints.join(', ')}.`,
    `Then call browser_vault capture_secret with name="${apiKey.envName}" and destination="viewer". Do not ask me which.`,
    '',
    `This sign-up's run id is ${runId}. Report progress with the report_signup_step tool and run="${runId}": when you reach each step, with status="waiting" when you need me, and with status="stopped" and the reason and what I should do when you stop. Also tell me in the chat.`,
  );

  return lines.join('\n');
}
