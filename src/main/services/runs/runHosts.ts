/**
 * The hosts that run durable runs, registered at launch. `runs:*` serves the merged progress views
 * of those that have them and routes an action to the host that lists the run. Quit suspends them
 * all.
 */
import type { RunProgressView } from '../../../shared/types/runs';
import type { RunProgress } from './runProgress';

interface SuspendableHost {
  /** From quit: no step outcome is journaled after this, so runs resume on the next launch. */
  suspendForQuit(): void;
}

export interface RunHost extends SuspendableHost {
  /** Null until the host's engine is open. */
  progress(): RunProgress | null;
  stopRun(runId: string): void;
  retryRun(runId: string): Promise<void>;
  giveUpRun(runId: string): Promise<void>;
}

/** A host whose runs the run list doesn't show, so it offers no stop, retry or give-up. */
export interface UnlistedRunHost extends SuspendableHost {
  progress(): null;
}

const hosts: Array<RunHost | UnlistedRunHost> = [];
const listeners = new Set<() => void>();
let unsubscribers: Array<() => void> = [];

/**
 * Register a listed host after its engine is open: its progress changes are subscribed here, once.
 * Quit suspends hosts in the order they register.
 */
export function registerRunHost(host: RunHost | UnlistedRunHost): void {
  hosts.push(host);
  const unsubscribe = host.progress()?.subscribe(() => {
    for (const listener of [...listeners]) listener();
  });
  if (unsubscribe) unsubscribers.push(unsubscribe);
}

/** Every host's views, newest first. */
export function runViews(): RunProgressView[] {
  const views = hosts.flatMap((host) => host.progress()?.list() ?? []);
  return views.sort((a, b) => b.createdAt - a.createdAt);
}

/** The host that lists `runId`. */
export function hostOf(runId: string): RunHost | null {
  return hosts.find((host): host is RunHost => host.progress()?.view(runId) != null) ?? null;
}

/** Suspends every host for quit, in registration order. One that throws goes to `onError` and the rest still suspend. */
export function suspendRunHosts(onError: (error: unknown) => void): void {
  for (const host of hosts) {
    try {
      host.suspendForQuit();
    } catch (error) {
      onError(error);
    }
  }
}

/** Fires after any host's progress changes. */
export function onRunViews(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function resetRunHostsForTests(): void {
  for (const unsubscribe of unsubscribers) unsubscribe();
  unsubscribers = [];
  hosts.length = 0;
  listeners.clear();
}
