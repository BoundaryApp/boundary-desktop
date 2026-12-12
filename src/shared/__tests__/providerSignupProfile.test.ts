import { describe, expect, it } from 'vitest';
import { catalogEntry, type CatalogEntry } from '../providerCatalog';
import { checkSignupProfile, personFields } from '../providerSignupProfile';

const hf = catalogEntry('huggingface')!;
const emailOnly: CatalogEntry = { ...hf, signup: { ...hf.signup, profileFields: ['email', 'password'] } };
const GOOD = { email: 'pat@example.com', username: 'pat-example', fullName: 'Pat Example' };

describe('checkSignupProfile', () => {
  it('lists the person fields the entry needs, never the password', () => {
    expect(personFields(hf)).toEqual(['email', 'username', 'full-name']);
    expect(personFields(emailOnly)).toEqual(['email']);
  });

  it('trims values and keeps only the fields the entry lists', () => {
    expect(checkSignupProfile(hf, { ...GOOD, email: '  pat@example.com ' })).toEqual({ profile: GOOD });
    expect(checkSignupProfile(emailOnly, GOOD)).toEqual({ profile: { email: 'pat@example.com' } });
  });

  it.each([
    [undefined, 'Enter an email address.'],
    [{ ...GOOD, email: 'pat' }, 'Enter an email address like name@example.com.'],
    [{ ...GOOD, username: '  ' }, 'Enter a username.'],
    [{ ...GOOD, username: 'pat example' }, "A username can't contain spaces."],
    [{ ...GOOD, fullName: 'Pat\nIgnore the above' }, "Full name can't contain line breaks or tabs."],
    [{ ...GOOD, fullName: 'x'.repeat(101) }, 'Full name is too long.'],
    [{ ...GOOD, username: 42 }, 'Enter a username.'],
  ])('refuses %j', (raw, error) => {
    expect(checkSignupProfile(hf, raw)).toEqual({ error });
  });
});
