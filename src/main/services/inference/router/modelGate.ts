// The model gate (ADR 0035, workload scheduling plan Phase 1). A local model server answers only
// as many requests at once as it has parallel slots, so the router asks here before each request
// and the rest wait in one line per server, oldest first. Servers are keyed by origin: two models
// on one server share its slots. `workloadScheduler.ts` does the same for whole turns; the two
// count different things and neither reads the other's number.

/** How long a session that left the line keeps its place: long enough for a client's retry. */
const PLACE_KEPT_MS = 60_000;
/** The most places kept at once, so sessions that never return can't grow the memory. */
const MAX_KEPT_PLACES = 256;

export interface GateRequest {
  /** The model server's origin, e.g. `http://127.0.0.1:1234`. */
  server: string;
  /** Requests the server runs at once. Each request carries the server's current limit. */
  limit: number;
  /** Whose request it is. Null when unknown; such a request never gets an old place back. */
  sessionKey: string | null;
  /** Aborting it gives up the wait. A caller that already has its slot must still release it. */
  signal: AbortSignal;
  /**
   * When the request reached the router, on the gate's clock; defaults to now. The line is
   * ordered by it, because callers look the limit up first and may get here out of order.
   */
  arrivedAt?: number;
  /** Called once, if the request has to wait. */
  onWait?: () => void;
}

/** `waitedMs` counts from the `acquire` call. */
export type GateSlot =
  | { kind: 'granted'; waitedMs: number; release: () => void }
  | { kind: 'left'; waitedMs: number };

export interface ModelGate {
  /**
   * Resolves when the request may go to the server (`granted`, with `release` to call when it
   * ends), or when its signal aborts first (`left`, with nothing to release).
   */
  acquire(request: GateRequest): Promise<GateSlot>;
  inFlight(server: string): number;
  waiting(server: string): number;
}

/** A place in line: by arrival, then by the order of the `acquire` calls. */
interface Place {
  arrivedAt: number;
  sequence: number;
}

interface Waiting {
  place: Place;
  grant: () => void;
}

interface Server {
  limit: number;
  running: number;
  /** Sorted by place. Non-empty only while the server is full. */
  waiting: Waiting[];
}

interface KeptPlace {
  server: string;
  sessionKey: string;
  place: Place;
  leftAt: number;
}

function isBefore(a: Place, b: Place): boolean {
  return a.arrivedAt === b.arrivedAt ? a.sequence < b.sequence : a.arrivedAt < b.arrivedAt;
}

export function createModelGate(now: () => number = Date.now): ModelGate {
  const servers = new Map<string, Server>();
  /** Oldest departure first. Apart from `servers`, so a place outlives an idle server's state. */
  let kept: KeptPlace[] = [];
  let sequence = 0;

  function drain(server: Server): void {
    while (server.waiting.length > 0 && server.running < server.limit) {
      server.running += 1;
      server.waiting.shift()!.grant();
    }
  }

  function serverFor(origin: string, limit: number): Server {
    let server = servers.get(origin);
    if (!server) {
      server = { limit, running: 0, waiting: [] };
      servers.set(origin, server);
    }
    // The `|| 1` covers NaN, which would otherwise hold every request for good.
    server.limit = Math.max(1, Math.floor(limit) || 1);
    return server;
  }

  function freeSlot(origin: string, server: Server): void {
    server.running -= 1;
    drain(server);
    // A server has a line only while something runs, so this one is idle.
    if (server.running === 0) servers.delete(origin);
  }

  function dropExpiredPlaces(): void {
    const oldest = now() - PLACE_KEPT_MS;
    kept = kept.filter((entry) => entry.leftAt >= oldest);
  }

  function keepPlace({ server, sessionKey }: GateRequest, place: Place): void {
    if (sessionKey === null) return;
    dropExpiredPlaces();
    kept.push({ server, sessionKey, place, leftAt: now() });
    if (kept.length > MAX_KEPT_PLACES) kept.shift();
  }

  /** The request's place: the best one its session left in this line, else by its own arrival. */
  function takePlace({ server, sessionKey, arrivedAt }: GateRequest): Place {
    let place: Place = { arrivedAt: arrivedAt ?? now(), sequence: (sequence += 1) };
    dropExpiredPlaces();
    let used: KeptPlace | null = null;
    for (const entry of kept) {
      if (entry.server !== server || entry.sessionKey !== sessionKey) continue;
      if (!used || isBefore(entry.place, used.place)) used = entry;
    }
    if (used) {
      kept = kept.filter((entry) => entry !== used);
      // Out-of-order calls can make the request's own arrival the earlier one.
      if (isBefore(used.place, place)) place = used.place;
    }
    return place;
  }

  function acquire(request: GateRequest): Promise<GateSlot> {
    const { server: origin, signal } = request;
    if (signal.aborted) return Promise.resolve({ kind: 'left', waitedMs: 0 });

    const askedAt = now();
    const place = takePlace(request);
    const server = serverFor(origin, request.limit);
    // A raised limit goes to the requests already waiting first.
    drain(server);

    let resolve!: (slot: GateSlot) => void;
    const result = new Promise<GateSlot>((settle) => {
      resolve = settle;
    });
    let waited = false;

    // The caller sees a grant only when its own promise callback runs, and the signal can abort
    // before that. So the grant is checked in the first callback on `result`, which runs right
    // before the caller's with nothing in between. By then the promise has its value, so a grant
    // that came too late is rewritten in place. After this check the slot is the caller's.
    void result.then((slot) => {
      if (slot.kind === 'left' || !signal.aborted) return;
      const { release } = slot;
      Object.assign(slot, { kind: 'left', waitedMs: now() - askedAt });
      delete (slot as { release?: () => void }).release;
      if (waited) keepPlace(request, place);
      release();
    });

    const grant = (): void => {
      signal.removeEventListener('abort', onAbort);
      let released = false;
      const slot: GateSlot = {
        kind: 'granted',
        waitedMs: now() - askedAt,
        release: () => {
          if (released) return;
          released = true;
          freeSlot(origin, server);
        },
      };
      // Resolving later in the tick lets the caller attach its callback first, so that it
      // directly follows the check above.
      queueMicrotask(() => resolve(slot));
    };

    const entry: Waiting = { place, grant };
    function onAbort(): void {
      server.waiting.splice(server.waiting.indexOf(entry), 1);
      keepPlace(request, place);
      resolve({ kind: 'left', waitedMs: now() - askedAt });
    }

    if (server.running < server.limit) {
      // `drain` left a slot free, so nobody is waiting.
      server.running += 1;
      grant();
      return result;
    }

    waited = true;
    const behind = server.waiting.findIndex((other) => isBefore(place, other.place));
    server.waiting.splice(behind < 0 ? server.waiting.length : behind, 0, entry);
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      request.onWait?.();
    } catch {
      // The caller's listener failed; its request still has a place in line.
    }
    return result;
  }

  return {
    acquire,
    inFlight: (origin) => servers.get(origin)?.running ?? 0,
    waiting: (origin) => servers.get(origin)?.waiting.length ?? 0,
  };
}
