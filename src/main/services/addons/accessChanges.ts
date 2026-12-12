/**
 * Tells whoever listens that an add-on instance's own access changed, such as Actual's budget
 * access set from its page. Circles sharing listens, so an instance shared at write is served
 * read-write again (ADR 0076). Add-ons don't import sharing; sharing subscribes here.
 */
type Listener = (addon: string, slug: string) => Promise<void>;

const listeners = new Set<Listener>();

/** Calls `cb` after each access change. Returns the unsubscribe function. */
export function onInstanceAccessChanged(cb: Listener): () => void {
  listeners.add(cb);
  return () => void listeners.delete(cb);
}

/** Runs every listener; each handles its own failures, and one that throws doesn't stop the rest. */
export async function instanceAccessChanged(addon: string, slug: string): Promise<void> {
  await Promise.allSettled([...listeners].map((cb) => cb(addon, slug)));
}
