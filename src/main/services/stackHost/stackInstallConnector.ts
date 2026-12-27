import { type SshStackHostLocation, sshLocationLabel } from "../../../shared/types/stackHostLocation";
import { errorText } from "../../../shared/utils/errorText";
import { reconnectDelayMs, stopsReconnecting } from "./reconnectPolicy";
import type { SshConnection } from "./sshConnection";
import { StackConnectError } from "./stackConnect";

/** What the `ssh` resource answers with: a live connection, or a failure waiting won't fix. */
export type SshResource =
  | { connection: SshConnection }
  | { failed: { reason: string; message: string } };

export interface StackInstallConnector {
  /** The `ssh` resource: null before `begin` and while it tries. */
  resource(): SshResource | null;
  /** Starts connecting for a parked run unless already. 'once': one attempt (a first start). 'backoff': until a stopping reason or `deadline`. Calls onAnswer once resource() is non-null. */
  begin(
    location: SshStackHostLocation,
    mode: "once" | "backoff",
    deadline: number,
  ): void;
  /** After a drop inside a step: closes the old connection, reconnects on the backoff; null on a stopping reason, the deadline or `signal`. Replaces resource() on success. */
  reconnect(
    signal: AbortSignal,
    deadline: number,
  ): Promise<SshConnection | null>;
  /** While backing off (begin 'backoff' or reconnect): when it began and failed attempts so far. */
  reconnecting(): { since: number; attempts: number } | null;
  /** Ends any attempt and closes the connection. */
  reset(): void;
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/** Resolves to `null` when `signal` aborts first; a connection that arrives after that is closed. */
async function connectUnlessAborted(
  attempt: Promise<SshConnection>,
  signal: AbortSignal,
): Promise<SshConnection | null> {
  let onAbort: () => void = () => undefined;
  const aborted = new Promise<null>((resolve) => {
    onAbort = (): void => resolve(null);
    if (signal.aborted) resolve(null);
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const connection = await Promise.race([attempt, aborted]);
    if (!connection) {
      attempt.then(
        (late): void => late.close(),
        (): void => undefined,
      );
    }
    return connection;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export function createStackInstallConnector(options: {
  connect(location: SshStackHostLocation): Promise<SshConnection>;
  onAnswer(): void;
  onChange(): void;
  log(message: string, data: Record<string, unknown>): void;
  now?: () => number;
}): StackInstallConnector {
  const now = options.now ?? Date.now;
  let resource: SshResource | null = null;
  let backingOff: { since: number; attempts: number } | null = null;
  let connecting = false;
  let location: SshStackHostLocation | null = null;
  let controller = new AbortController();

  const reasonOf = (error: unknown) =>
    error instanceof StackConnectError ? error.reason : "connect_failed";
  const messageOf = (error: unknown) => errorText(error, "Couldn’t connect.");

  /** One connection with the backoff; null when `signal` aborted (a connection that arrives late is closed). */
  async function backoff(
    host: SshStackHostLocation,
    deadline: number,
    signal: AbortSignal,
  ): Promise<SshResource | null> {
    const since = now();
    backingOff = { since, attempts: 0 };
    options.onChange();
    options.log("install reconnecting", {});
    for (;;) {
      await pause(reconnectDelayMs(backingOff.attempts), signal);
      if (signal.aborted) return null;
      try {
        // An attempt that hangs must not outlast Give up or Stop.
        const connection = await connectUnlessAborted(
          options.connect(host),
          signal,
        );
        if (!connection) return null;
        if (signal.aborted) {
          connection.close();
          return null;
        }
        options.log("install reconnected", { ms: now() - since });
        return { connection };
      } catch (error) {
        if (signal.aborted) return null;
        const reason = reasonOf(error);
        options.log("install reconnect attempt", {
          reason,
          attempt: backingOff.attempts + 1,
        });
        if (
          stopsReconnecting(reason as Parameters<typeof stopsReconnecting>[0])
        ) {
          return { failed: { reason, message: messageOf(error) } };
        }
        backingOff = { since, attempts: backingOff.attempts + 1 };
        options.onChange();
        // The deadline limits retries; the attempt that just failed was always made.
        if (now() >= deadline) {
          return {
            failed: {
              reason: "timed_out",
              message: `Couldn’t reconnect to ${sshLocationLabel(host)} within 4 hours.`,
            },
          };
        }
      }
    }
  }

  async function once(
    host: SshStackHostLocation,
    signal: AbortSignal,
  ): Promise<SshResource | null> {
    try {
      const connection = await options.connect(host);
      if (signal.aborted) {
        connection.close();
        return null;
      }
      return { connection };
    } catch (error) {
      if (signal.aborted) return null;
      return { failed: { reason: reasonOf(error), message: messageOf(error) } };
    }
  }

  return {
    resource: () => resource,
    reconnecting: () => backingOff,
    begin(host, mode, deadline) {
      if (connecting || resource) return;
      location = host;
      connecting = true;
      const signal = controller.signal;
      void (
        mode === "once" ? once(host, signal) : backoff(host, deadline, signal)
      ).then((result) => {
        if (signal.aborted || !result) return;
        connecting = false;
        backingOff = null;
        resource = result;
        options.onAnswer();
      });
    },
    async reconnect(signal, deadline) {
      if (!location) return null;
      if (resource && "connection" in resource) resource.connection.close();
      resource = null;
      const own = controller.signal;
      const either = AbortSignal.any([signal, own]);
      const result = await backoff(location, deadline, either);
      if (own.aborted) {
        if (result && "connection" in result) result.connection.close();
        return null;
      }
      backingOff = null;
      options.onChange();
      if (!result || "failed" in result) return null;
      resource = result;
      return result.connection;
    },
    reset() {
      controller.abort();
      controller = new AbortController();
      if (resource && "connection" in resource) resource.connection.close();
      resource = null;
      backingOff = null;
      connecting = false;
    },
  };
}
