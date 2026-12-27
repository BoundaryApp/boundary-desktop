/** A Circle's records: reading them from the view, reporting what changed, and writing them. */
import { CHAT_FORMAT, isRecordName, isRecordScope, isRecordValue, RECORDS_PREFIX, type CircleRecord, type CircleRecordScope } from './circleOps';
import { errorName } from './errorKind';
import type { CircleRecordChange, CircleRecordEntry } from './networkMessages';
import type { CircleAccess, OpenCircle } from './openCircle';

export interface CircleRecordActionsOptions {
  access: CircleAccess;
  /** A scan replaced `circle.records`. Runs before `onRecord` reports what changed. */
  onScanned: (circle: OpenCircle) => void;
  /** A record of an app passed to `setApps` changed. */
  onRecord?: (change: CircleRecordChange) => void;
  /** Whether the network is closing, when a failed scan is expected. */
  closed: () => boolean;
  log: (message: string, data?: Record<string, unknown>) => void;
}

export class CircleRecordActions {
  private readonly access: CircleAccess;
  private apps = new Set<string>();

  constructor(private readonly options: CircleRecordActionsOptions) {
    this.access = options.access;
  }

  /** The apps `onRecord` reports. Records of other apps still replicate and stay in the view. */
  setApps(apps: string[]): void {
    this.apps = new Set(apps);
  }

  /** The records in a Circle's view now, with whether each is confirmed. */
  private async read(circle: OpenCircle): Promise<Map<string, CircleRecordEntry>> {
    const records = new Map<string, CircleRecordEntry>();
    const range = { gte: RECORDS_PREFIX, lt: `${RECORDS_PREFIX}\xff` };
    for await (const { key, seq, value } of circle.view.createReadStream(range)) {
      records.set(key, {
        ...(value as CircleRecord),
        circleKey: circle.secrets.key!,
        confirmed: seq < circle.view.core.signedLength,
      });
    }
    return records;
  }

  /**
   * Report what differs from the last scan. Comparing whole states, not following appends, also
   * covers Autobase undoing and reordering unconfirmed entries.
   */
  async scan(circle: OpenCircle): Promise<void> {
    let records: Map<string, CircleRecordEntry>;
    try {
      records = await this.read(circle);
    } catch (err) {
      // The view closes under a scan when the Circle does.
      if (!circle.closing && !this.options.closed()) this.options.log('record scan failed', { error: errorName(err) });
      return;
    }
    const previous = circle.records;
    circle.records = records;
    this.options.onScanned(circle);
    for (const [key, record] of records) {
      const before = previous.get(key);
      if (before && JSON.stringify(before) === JSON.stringify(record)) continue;
      this.report({ ...record, deleted: false });
    }
    for (const [key, record] of previous) {
      if (!records.has(key)) this.report({ ...record, value: null, deleted: true });
    }
  }

  private report(change: CircleRecordChange): void {
    if (this.apps.has(change.app)) this.options.onRecord?.(change);
  }

  /** `apply` skips what this device may not write without saying so, so check first. */
  private writable(key: string, app: string, scope: CircleRecordScope, record: string): OpenCircle {
    if (!isRecordName(app) || !isRecordName(record) || !isRecordScope(scope)) throw new Error('That isn’t a record name.');
    const circle = this.access.circle(key);
    const me = this.access.requireMe(circle);
    if (scope === 'circle' && me.role !== 'admin') throw new Error('Only admins can change this Circle’s records.');
    return circle;
  }

  /** `keep` makes a `member` record stay after this user leaves, until an admin deletes it. */
  async set(
    key: string,
    app: string,
    scope: CircleRecordScope,
    record: string,
    value: unknown,
    { keep = false }: { keep?: boolean } = {}
  ): Promise<void> {
    const circle = this.writable(key, app, scope, record);
    if (!isRecordValue(value)) throw new Error('That record is too long, or isn’t JSON.');
    if (keep && scope !== 'member') throw new Error('Only a member’s own records can be kept.');
    if (keep && circle.state.format < CHAT_FORMAT) throw new Error('This Circle can’t keep records after their member leaves.');
    await this.access.append(circle, { type: 'record-set', app, scope, key: record, value, ...(keep ? { keep: true as const } : {}) });
  }

  /** With `identity`, an admin deletes a kept record of someone who is no longer a member. */
  async delete(key: string, app: string, scope: CircleRecordScope, record: string, identity?: string): Promise<void> {
    const circle = this.writable(key, app, scope, record);
    if (identity === undefined || identity === this.access.identity) {
      await this.access.append(circle, { type: 'record-del', app, scope, key: record });
      return;
    }
    const me = this.access.myMember(circle);
    if (me?.role !== 'admin') throw new Error('Only admins can delete another member’s record.');
    if (scope !== 'member' || circle.state.format < CHAT_FORMAT) throw new Error('That record can’t be deleted for someone else.');
    if (circle.state.members.some((member) => member.identity === identity)) throw new Error('That person is still in this Circle.');
    await this.access.append(circle, { type: 'record-del', app, scope, key: record, identity });
  }

  /** One app's records in a Circle: its `circle` records and every member's. */
  async list(key: string, app: string): Promise<CircleRecordEntry[]> {
    const records = await this.read(this.access.circle(key));
    return [...records.values()].filter((record) => record.app === app);
  }
}
