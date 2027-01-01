/**
 * Which starts of the stack are under way, for work that must not run beside one: `compose up`
 * runs the profile bootstraps and creates hermes, as an add-on reload does.
 */
import { getAssistantStackLifecycle } from './stackLifecycle';

/** Whole starts: bringing the stack up, then applying the model settings, which can restart hermes. */
const starts = new Set<Promise<unknown>>();
/** The part of each that brings the stack up. */
const bringUps = new Set<Promise<unknown>>();

function track<T>(work: Promise<T>, sets: Set<Promise<unknown>>[]): Promise<T> {
  // Removed before the caller continues, so nobody awaiting the start still sees it running.
  const tracked: Promise<T> = work.finally(() => sets.forEach((set) => set.delete(tracked)));
  sets.forEach((set) => set.add(tracked));
  return tracked;
}

/** Counts `work` as a start until it settles. Await the promise it returns, not `work`. */
export const trackStackStart = <T>(work: Promise<T>): Promise<T> => track(work, [starts]);

/** The same for the part of a start that brings the stack up. */
export const trackStackBringUp = <T>(work: Promise<T>): Promise<T> => track(work, [starts, bringUps]);

/** True from a start's beginning until the stack is up; the model settings step comes after. */
export const isStackComingUp = (): boolean => bringUps.size > 0 && getAssistantStackLifecycle().phase !== 'ready';

/** True until every start has ended, its model settings step included. */
export const isStackStartRunning = (): boolean => starts.size > 0;

/** Resolves once no start is running, whether they succeeded or failed. */
export async function whenStackStartSettled(): Promise<void> {
  while (starts.size > 0) await Promise.allSettled([...starts]);
}
