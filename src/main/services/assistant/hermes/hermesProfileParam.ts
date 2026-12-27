/** A named profile, trimmed; null for the default one. */
export function profileKey(profile: string | null | undefined): string | null {
  return profile?.trim() || null;
}

/** The `profile` param of a gateway call, left out for the default profile. */
export function profileParam(profile: string | null | undefined): { profile?: string } {
  const name = profileKey(profile);
  return name ? { profile: name } : {};
}
