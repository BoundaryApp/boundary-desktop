import type { CatalogEntry, ProfileField } from './providerCatalog';
import type { SignupProfile } from './types/providerSignup';

/** The fields the person fills in on the sheet, in the order the sheet shows them. */
export type PersonField = Exclude<ProfileField, 'password'>;

const PERSON_FIELDS: readonly PersonField[] = ['email', 'username', 'full-name'];

export const PROFILE_KEYS: Record<PersonField, keyof SignupProfile> = {
  email: 'email',
  username: 'username',
  'full-name': 'fullName',
};

export const PROFILE_LABELS: Record<PersonField, string> = {
  email: 'Email address',
  username: 'Username',
  'full-name': 'Full name',
};

const MISSING: Record<PersonField, string> = {
  email: 'Enter an email address.',
  username: 'Enter a username.',
  'full-name': 'Enter a full name.',
};

const MAX_LENGTH = 100;
// The values go into the agent's first message, so a line break could add a line of its own.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

export function personFields(entry: CatalogEntry): PersonField[] {
  return PERSON_FIELDS.filter((field) => entry.signup.profileFields.includes(field));
}

function fieldProblem(field: PersonField, value: string): string | null {
  const label = PROFILE_LABELS[field];
  if (!value) return MISSING[field];
  if (value.length > MAX_LENGTH) return `${label} is too long.`;
  if (CONTROL.test(value)) return `${label} can't contain line breaks or tabs.`;
  if (field === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return 'Enter an email address like name@example.com.';
  // The username is in the profile's URL, so it can't have spaces.
  if (field === 'username' && /\s/.test(value)) return "A username can't contain spaces.";
  return null;
}

/**
 * Checks the sheet's values against what the entry's form needs, trimmed. Takes `unknown`
 * because the profile arrives over IPC.
 */
export function checkSignupProfile(
  entry: CatalogEntry,
  raw: unknown
): { profile: SignupProfile } | { error: string } {
  const input = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const profile: SignupProfile = {};
  for (const field of personFields(entry)) {
    const key = PROFILE_KEYS[field];
    const value = typeof input[key] === 'string' ? (input[key] as string).trim() : '';
    const problem = fieldProblem(field, value);
    if (problem) return { error: problem };
    profile[key] = value;
  }
  return { profile };
}
