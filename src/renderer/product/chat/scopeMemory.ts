/**
 * The conversation last open in each scope (ADR 0084 §2, quiet start spec decision 5), so
 * switching back to a scope opens it again. `null` means the scope's empty composer was open.
 * Kept for the app's run, outside the chat screen, which unmounts for other destinations.
 */
const lastOpen = new Map<string, string | null>();

const keyOf = (projectId: string | null): string => projectId ?? '';

export function rememberScopeChat(projectId: string | null, chatId: string | null): void {
  lastOpen.set(keyOf(projectId), chatId);
}

/** The chat last open in the scope; null for its empty composer or when nothing was open. */
export function lastScopeChat(projectId: string | null): string | null {
  return lastOpen.get(keyOf(projectId)) ?? null;
}

export function resetScopeMemoryForTests(): void {
  lastOpen.clear();
}
