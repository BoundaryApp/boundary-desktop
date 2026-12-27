import React, { useEffect, useState } from 'react';
import type { CatalogEntry, KnownStop } from '../../../shared/providerCatalog';
import {
  checkSignupProfile,
  personFields,
  PROFILE_KEYS,
  PROFILE_LABELS,
  type PersonField,
} from '../../../shared/providerSignupProfile';
import type { SignupProfile } from '../../../shared/types/providerSignup';
import { APP_NAME } from '../../../shared/buildIdentity';
import { Button } from '../../components/ui/button';
import { Field } from '../../components/ui/field';
import { Input } from '../../components/ui/input';
import { Sheet } from '../../components/ui/sheet';

const UNTRIED =
  `This sign-up hasn't been run yet, so the agent may stop at a step ${APP_NAME} doesn't know about.`;

function stopLine(stop: KnownStop, name: string): string {
  switch (stop) {
    case 'captcha':
      return 'A CAPTCHA on the sign-up form. You solve it.';
    case 'phone':
      return 'Phone verification. You enter the number and code.';
    case 'payment':
      return `${name} may need a payment method or credits before the key works.`;
    case 'third-party-sign-in-only':
      return `${name} only offers sign-in with another account, so you sign in yourself.`;
  }
}

function verificationLine(entry: CatalogEntry): string | null {
  if (entry.signup.verification === 'email-code') {
    return `${entry.displayName} emails a code. The agent asks you for it.`;
  }
  if (entry.signup.verification === 'email-link') {
    return `${entry.displayName} emails a link. The agent asks you to open it.`;
  }
  return null;
}

const FIELD_HINTS: Partial<Record<PersonField, string>> = {
  username: 'Shown on your public profile.',
  'full-name': 'Shown on your public profile.',
};

const INPUT_TYPES: Record<PersonField, { type: string; autoComplete: string }> = {
  email: { type: 'email', autoComplete: 'email' },
  username: { type: 'text', autoComplete: 'off' },
  'full-name': { type: 'text', autoComplete: 'name' },
};

function TermsLine({ entry }: { entry: CatalogEntry }): React.ReactElement | null {
  const terms = entry.signup.terms ?? [];
  if (terms.length === 0) return null;
  return (
    <p>
      {`Start accepts ${entry.displayName}'s `}
      {terms.map((doc, index) => (
        <React.Fragment key={doc.url}>
          {index > 0 ? ' and ' : null}
          <a href={doc.url} target="_blank" rel="noreferrer">
            {doc.label}
          </a>
        </React.Fragment>
      ))}
      {' for the new account. The agent ticks that box and no other.'}
    </p>
  );
}

/**
 * What the agent will do and where it stops for the person, shown before a sign-up starts. It
 * also takes the form's values the person gives (email, username, full name), so the agent
 * doesn't ask for them or make them up.
 */
export const SignupStartSheet: React.FC<{
  entry: CatalogEntry;
  open: boolean;
  busy: boolean;
  error: string | null;
  /** Display name of another provider's open sign-up, which Start gives up. */
  givesUp?: string;
  onStart: (profile: SignupProfile) => void;
  onClose: () => void;
}> = ({ entry, open, busy, error, givesUp, onStart, onClose }) => {
  const name = entry.displayName;
  const verification = verificationLine(entry);
  const titleId = `signup-start-title-${entry.id}`;
  const fields = personFields(entry);
  const [values, setValues] = useState<SignupProfile>({});
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    if (open) setProblem(null);
  }, [open]);

  const start = () => {
    const checked = checkSignupProfile(entry, values);
    if ('error' in checked) {
      setProblem(checked.error);
      return;
    }
    setProblem(null);
    onStart(checked.profile);
  };
  const shownError = problem ?? error;

  return (
    <Sheet
      open={open}
      onClose={onClose}
      busy={busy}
      titleId={titleId}
      title={`Sign up for ${name}`}
      error={shownError ? <p role="alert">{shownError}</p> : undefined}
      actions={
        <>
          <Button variant="primary" type="button" disabled={busy} onClick={start}>
            Start
          </Button>
          <Button variant="secondary" type="button" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
        </>
      }
    >
      <p>
        {`The agent creates a ${name} account in its own browser, creates an API key, and hands the key to ${APP_NAME}. It fills the form with what you enter here and leaves optional fields empty. You approve the saved login and the key before anything is kept.`}
      </p>
      {fields.map((field) => {
        const key = PROFILE_KEYS[field];
        const id = `signup-${entry.id}-${field}`;
        return (
          <Field key={field} label={PROFILE_LABELS[field]} htmlFor={id} hint={FIELD_HINTS[field]}>
            <Input
              id={id}
              type={INPUT_TYPES[field].type}
              autoComplete={INPUT_TYPES[field].autoComplete}
              spellCheck={false}
              disabled={busy}
              value={values[key] ?? ''}
              onChange={(event) => setValues((prev) => ({ ...prev, [key]: event.target.value }))}
            />
          </Field>
        );
      })}
      {verification ? <p>{verification}</p> : null}
      {entry.knownStops.length > 0 ? (
        <section>
          <h3>Where the agent stops for you</h3>
          <ul>
            {entry.knownStops.map((stop) => (
              <li key={stop}>{stopLine(stop, name)}</li>
            ))}
          </ul>
        </section>
      ) : null}
      {entry.verified?.outcome !== 'passed' ? <p>{UNTRIED}</p> : null}
      <TermsLine entry={entry} />
      {givesUp ? <p>{`This gives up the open ${givesUp} sign-up.`}</p> : null}
    </Sheet>
  );
};
