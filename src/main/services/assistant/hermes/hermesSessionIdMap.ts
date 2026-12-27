/** Keeps runtime → stored session ids across restarts, so a runtime id still resolves later. */
export interface StoredIdArchive {
  get(runtimeId: string): string | null;
  set(runtimeId: string, storedId: string): void;
}

/**
 * Runtime session id → stored (state.db) id. The gateway hands out a runtime id on
 * create / resume; anything that writes lineage (`parent_session_id`) needs the stored
 * one, or the row fails its foreign key and the branch is never saved.
 */
export class SessionIdMap {
  private readonly storedIds = new Map<string, string>();
  private archive: StoredIdArchive | null = null;

  setArchive(archive: StoredIdArchive | null): void {
    this.archive = archive;
  }

  link(runtimeId: string, storedId: string): void {
    this.storedIds.set(runtimeId, storedId);
    if (runtimeId !== storedId) this.archive?.set(runtimeId, storedId);
  }

  /** The stored id for a runtime id this client (or an earlier run) created or resumed; otherwise the id itself. */
  stored(sessionId: string): string {
    return this.storedIds.get(sessionId) ?? this.archive?.get(sessionId) ?? sessionId;
  }

  /** The latest runtime id this connection opened for a stored id, if any. */
  runtime(storedId: string): string | null {
    let latest: string | null = null;
    for (const [runtimeId, stored] of this.storedIds) {
      if (stored === storedId) latest = runtimeId;
    }
    return latest;
  }

  /** The runtime id to address a session by, given either of its ids; null when this connection opened none. */
  live(sessionId: string): string | null {
    return this.runtime(sessionId) ?? (this.storedIds.has(sessionId) ? sessionId : null);
  }

  /** Drops every runtime id of a stored session. The archive keeps its entries. */
  forgetStored(storedId: string): void {
    for (const [runtimeId, stored] of [...this.storedIds]) {
      if (stored === storedId) this.storedIds.delete(runtimeId);
    }
  }
}
