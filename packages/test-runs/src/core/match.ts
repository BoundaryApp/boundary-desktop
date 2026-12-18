type Fields = Record<string, unknown>;

/** True when every key in `match` is strictly equal in `data`. An empty `match` matches anything. */
export function matches(match: Fields, data: Fields): boolean {
  return Object.entries(match).every(([key, value]) => data[key] === value);
}

/**
 * Matches a state query's result. A result with exactly one array field (a list of items)
 * matches when any item does; any other result is matched as a whole.
 */
export function matchesState(match: Fields, data: Fields): boolean {
  const lists = Object.values(data).filter(Array.isArray);
  if (lists.length !== 1) return matches(match, data);
  return lists[0].some((item) => typeof item === 'object' && item !== null && matches(match, item as Fields));
}
