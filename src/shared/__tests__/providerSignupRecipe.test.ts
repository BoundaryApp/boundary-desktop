import { describe, expect, it } from 'vitest';
import { PROVIDER_CATALOG, type CatalogEntry, type VerificationKind } from '../providerCatalog';
import { signupRecipe } from '../providerSignupRecipe';

const RUN = '0123456789abcdef0123456789abcdef';

function withVerification(entry: CatalogEntry, verification: VerificationKind): CatalogEntry {
  return { ...entry, signup: { ...entry.signup, verification } };
}

describe.each(PROVIDER_CATALOG.map((e) => [e.id, e] as const))('signupRecipe for %s', (_id, entry) => {
  it('carries the entry data and the capture call', () => {
    const text = signupRecipe(entry, RUN);
    for (const part of [
      entry.displayName,
      entry.signup.url,
      entry.apiKey.pageUrl,
      ...entry.apiKey.hints,
      'browser-signup',
      'capture_secret',
      `name="${entry.apiKey.envName}"`,
      'destination="viewer"',
      'Never ask me for a password',
      'create_login',
    ]) {
      expect(text).toContain(part);
    }
    expect(text).not.toContain('destination="env"');
  });

  it('describes verification by kind', () => {
    const code = signupRecipe(withVerification(entry, 'email-code'), RUN);
    expect(code).toContain('enter_code');
    const link = signupRecipe(withVerification(entry, 'email-link'), RUN);
    expect(link).toContain('open the link');
    const none = signupRecipe(withVerification(entry, 'none'), RUN);
    expect(none).not.toContain('enter_code');
    expect(none).not.toContain('open the link');
  });

  it('lists known stops', () => {
    const all = signupRecipe({
      ...entry,
      knownStops: ['captcha', 'phone', 'payment', 'third-party-sign-in-only'],
    }, RUN);
    for (const word of ['CAPTCHA', 'phone', 'payment', 'sign-in']) expect(all).toContain(word);
    const none = signupRecipe({ ...entry, knownStops: [] }, RUN);
    expect(none).not.toContain('CAPTCHA');
    expect(none).not.toContain('phone number');
  });

  it('gives the run id and asks for step reports', () => {
    const text = signupRecipe(entry, RUN);
    expect(text).toContain(`This sign-up's run id is ${RUN}.`);
    expect(text).toContain('report_signup_step');
    expect(text).toContain(`run="${RUN}"`);
    expect(text).not.toContain('When you stop anywhere');
  });

  it('hands over the profile and tells the agent not to ask for it or make values up', () => {
    const text = signupRecipe(entry, RUN, {
      email: 'pat@example.com',
      username: 'pat-example',
      fullName: 'Pat Example',
    });
    expect(text).not.toContain('Ask me which email address');
    expect(text).toContain('Do not ask me for them again');
    expect(text).toContain('Never make up a value for a field about me.');
    expect(text).toContain('Leave optional fields empty.');
    for (const field of ['email', 'username', 'full-name'] as const) {
      if (!entry.signup.profileFields.includes(field)) continue;
      const line = { email: '- Email address: pat@example.com', username: '- Username: pat-example', 'full-name': '- Full name: Pat Example' }[field];
      expect(text).toContain(line);
    }
  });

  it('accepts the listed terms only', () => {
    const withTerms = signupRecipe(
      { ...entry, signup: { ...entry.signup, terms: [{ label: 'Terms of Service', url: 'https://example.com/tos' }] } },
      RUN
    );
    expect(withTerms).toContain(`I accept ${entry.displayName}'s Terms of Service (https://example.com/tos).`);
    expect(withTerms).toContain('Do not accept any other terms');
    const without = signupRecipe({ ...entry, signup: { ...entry.signup, terms: undefined } }, RUN);
    expect(without).not.toContain('I accept');
  });

  it('leaves the agent free to ask through clarify', () => {
    expect(signupRecipe(entry, RUN)).not.toContain('clarify');
  });

  it('names no other provider', () => {
    const text = signupRecipe(entry, RUN);
    for (const other of PROVIDER_CATALOG) {
      if (other.id !== entry.id) expect(text).not.toContain(other.displayName);
    }
  });
});
