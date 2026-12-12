import React, { useCallback, useMemo, useState } from 'react';
import { Input } from '../../components/ui/input';

/** A name and the slug made from it, as the channel and agent sheets edit them. */
export interface NameSlug {
  title: string;
  /** The slug as shown and submitted: the typed one, else the one made from the name. */
  slug: string;
  /** Sets the name; the slug follows it until the slug is edited. */
  setTitle: (next: string) => void;
  /** Sets the slug; from then on it no longer follows the name. */
  setSlug: (next: string) => void;
  /** Starts over from these values; `slugTouched` keeps the slug from following the name. */
  reset: (title?: string, slug?: string, slugTouched?: boolean) => void;
}

/** `slugFromName` makes the slug from the name: the agent or the channel helper. */
export function useNameSlug(slugFromName: (name: string) => string): NameSlug {
  const [title, setTitleState] = useState('');
  const [slug, setSlugState] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const derivedSlug = useMemo(() => slugFromName(title), [slugFromName, title]);

  const setTitle = useCallback(
    (next: string) => {
      setTitleState(next);
      if (!slugTouched) setSlugState(slugFromName(next));
    },
    [slugFromName, slugTouched]
  );
  const setSlug = useCallback((next: string) => {
    setSlugTouched(true);
    setSlugState(next);
  }, []);
  const reset = useCallback((nextTitle = '', nextSlug = '', touched = false) => {
    setTitleState(nextTitle);
    setSlugState(nextSlug);
    setSlugTouched(touched);
  }, []);

  return { title, slug: slug || derivedSlug, setTitle, setSlug, reset };
}

/** The Name and Slug fields for a `useNameSlug` value. */
export const NameSlugFields: React.FC<{
  value: NameSlug;
  busy: boolean;
  nameLabel?: string;
  slugLabel?: string;
  namePlaceholder?: string;
}> = ({ value, busy, nameLabel = 'Name', slugLabel = 'Slug', namePlaceholder }) => (
  <>
    <label className="wb-field">
      <span>{nameLabel}</span>
      <Input
        value={value.title}
        onChange={(e) => value.setTitle(e.target.value)}
        disabled={busy}
        autoFocus
        placeholder={namePlaceholder}
      />
    </label>
    <label className="wb-field">
      <span>{slugLabel}</span>
      <Input
        className="font-mono"
        value={value.slug}
        onChange={(e) => value.setSlug(e.target.value)}
        disabled={busy}
      />
    </label>
  </>
);
