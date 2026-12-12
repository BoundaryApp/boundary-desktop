/**
 * Turns a call's connections into call log events (metadata only). `call.connect` carries the
 * chosen path's shape and `call.candidates` what ICE chose from. A connected link's stats are then read every `LOG_SAMPLE_MS`: each reading
 * logs a `call.sample` over the window since the last good one, and a `call.path-switch` first
 * when the selected pair changed. The end event uses the last reading even though the link is
 * closing by then: the path at the end, how often it changed, and loss, bitrate and video
 * freezes over the call.
 */
import type { CallLogInput } from '@boundary/circles/shared';
import { pairTag, readConnectStats, readMediaStats, readPathShape, readSample, selectedPairId, type PathShape } from './callStats';

export const LOG_SAMPLE_MS = 5_000;

type Report = Parameters<typeof readConnectStats>[0];

export interface StatsSource {
  getStats(): Promise<Report>;
  /** The tunnel endpoint's port, which tells a tunnel path from a direct one. */
  readonly tunnelPort: number | null;
}

interface Watched {
  peer: string;
  first: Report;
  firstAt: number;
  last: Report;
  lastAt: number;
  /** The start of the current sample window. Moves on every good reading, unlike `first`. */
  prev: Report;
  prevAt: number;
  pairId: string | null;
  switches: number;
}

const round = (value: number | undefined) => (value === undefined ? undefined : Math.round(value * 10) / 10);

/** Drops undefined values so the event holds only what was measured. */
function defined<T extends object>(input: T): T {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)) as T;
}

const yesNo = (value: boolean | undefined) => (value === undefined ? undefined : value ? ('yes' as const) : ('no' as const));

/** The selected pair's address classes and protocol, for connect and path-switch events. */
function pathFields(shape: PathShape): Pick<CallLogInput, 'localClass' | 'remoteClass' | 'protocol'> {
  return { localClass: shape.localClass, remoteClass: shape.remoteClass, protocol: shape.protocol };
}

export class CallLogger {
  private watched = new Map<StatsSource, Watched>();
  /** Links that ended, so a connect still reading stats doesn't start watching one. */
  private gone = new WeakSet<StatsSource>();
  private timer: ReturnType<typeof setInterval> | null = null;
  /** A reading is in flight; the next tick skips rather than start a window from the same start. */
  private sampling = false;
  private s: string;

  constructor(
    session: string,
    private log: (input: CallLogInput) => void
  ) {
    this.s = session.slice(0, 8);
  }

  async connected(report: { identity: string; role: 'offer' | 'answer'; ms: number }, link: StatsSource): Promise<void> {
    const peer = report.identity.slice(0, 8);
    const base: CallLogInput = { kind: 'connect', s: this.s, peer, role: report.role, ms: round(report.ms) };
    const stats = await link.getStats().catch((): null => null);
    if (!stats) {
      this.log(base);
      return;
    }
    const connect = readConnectStats(stats, link.tunnelPort ?? undefined);
    const shape = readPathShape(stats);
    this.log(
      defined({
        ...base,
        path: connect.path,
        localType: connect.localType,
        remoteType: connect.remoteType,
        rttMs: round(connect.rttMs),
        ...pathFields(shape),
        localNetwork: shape.localNetwork,
        localVpn: yesNo(shape.localVpn),
      })
    );
    this.log(
      defined({
        kind: 'candidates' as const,
        s: this.s,
        peer,
        localClasses: shape.localClasses.length > 0 ? shape.localClasses.join(',') : undefined,
        localHosts: shape.localHosts.length > 0 ? shape.localHosts.join(',') : undefined,
        sharedV4Prefix: yesNo(shape.sharedV4Prefix),
        pairs: shape.pairs,
        pairsSucceeded: shape.pairsSucceeded,
      })
    );
    if (this.gone.has(link)) return;
    const now = Date.now();
    this.watched.set(link, {
      peer,
      first: stats,
      firstAt: now,
      last: stats,
      lastAt: now,
      prev: stats,
      prevAt: now,
      pairId: selectedPairId(stats),
      switches: 0,
    });
    this.timer ??= setInterval(() => void this.sample(), LOG_SAMPLE_MS);
  }

  ended(report: { identity: string; seconds: number }, link: StatsSource): void {
    this.gone.add(link);
    const watched = this.watched.get(link);
    this.watched.delete(link);
    if (this.watched.size === 0) this.stop();
    const base: CallLogInput = { kind: 'end', s: this.s, peer: report.identity.slice(0, 8), seconds: report.seconds };
    if (!watched) {
      this.log(base);
      return;
    }
    const connect = readConnectStats(watched.last, link.tunnelPort ?? undefined);
    const media = readMediaStats(watched.first, watched.last, (watched.lastAt - watched.firstAt) / 1000);
    this.log(
      defined({
        ...base,
        path: connect.path,
        pathSwitches: watched.switches,
        rttMs: round(connect.rttMs),
        lossInPct: round(media.lossInPct),
        kbpsIn: round(media.kbpsIn),
        kbpsOut: round(media.kbpsOut),
        freezes: media.freezes,
      })
    );
  }

  dispose(): void {
    this.watched.clear();
    this.stop();
  }

  private stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async sample(): Promise<void> {
    if (this.sampling) return;
    this.sampling = true;
    try {
      await this.readAll();
    } finally {
      this.sampling = false;
    }
  }

  private async readAll(): Promise<void> {
    await Promise.all(
      [...this.watched].map(async ([link, watched]) => {
        const stats = await link.getStats().catch((): null => null);
        if (!stats || this.watched.get(link) !== watched) return;
        const now = Date.now();
        const base = { s: this.s, peer: watched.peer };
        const pairId = selectedPairId(stats);
        if (pairId && watched.pairId && pairId !== watched.pairId) {
          watched.switches++;
          // Candidate types and this Mac's adapter too: on a Mac with Wi-Fi and a cable, both
          // adapters have the same address class, so only these tell the two paths apart.
          const shape = readPathShape(stats);
          const types = readConnectStats(stats);
          this.log(
            defined({
              kind: 'path-switch',
              ...base,
              localType: types.localType,
              remoteType: types.remoteType,
              ...pathFields(shape),
              localNetwork: shape.localNetwork,
              pair: pairTag(pairId),
            })
          );
        }
        watched.pairId = pairId ?? watched.pairId;
        this.log(defined({ kind: 'sample', ...base, ...readSample(watched.prev, stats, (now - watched.prevAt) / 1000) }));
        watched.prev = stats;
        watched.prevAt = now;
        watched.last = stats;
        watched.lastAt = now;
      })
    );
  }
}
