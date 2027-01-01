import { readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { UpdateChannel } from '../../../shared/types/updates';
import { errorName } from '../../../shared/utils/errorText';
import { createSerialQueue } from '../../../shared/utils/serialQueue';
import { writeFileAtomic } from '../../fsAtomic';
import { fetchEnvelope, openEnvelope } from '../../signedEnvelope';
import { parseChannelFile, type ChannelDrop, type ChannelFile } from './channelFile';

/**
 * Fetches, verifies and keeps one channel's signed file (docs/updates-plan.md decision 1). A file
 * is accepted when a pinned key signed it, it parses, it hasn't expired and its serial isn't below
 * the highest one accepted. That serial is also stored apart from the file, so removing the kept
 * copy doesn't let an older file back in. The copy on disk is verified again when loaded.
 */

/** How far ahead of the computer's clock a fetched file may be issued. */
const FUTURE_LIMIT_MS = 24 * 60 * 60 * 1000;

export type ChannelStatus =
  | 'updated'
  | 'unchanged'
  | 'bad-signature'
  | 'rollback'
  | 'reused-serial'
  | 'future'
  | 'expired'
  | 'invalid'
  | 'unreachable';

/** Metadata only: statuses, serials and entry positions. */
export type ChannelLog = (message: string, data?: Record<string, unknown>) => void;

interface AcceptedFile {
  file: ChannelFile;
  dropped: ChannelDrop[];
  body: Buffer;
}

export interface ChannelStoreOptions {
  dir: string;
  url: string;
  channel: UpdateChannel;
  /** SPKI PEM. A file signed by any of them is accepted. */
  publicKeys: readonly string[];
  /** The highest serial accepted on this channel; 0 before the first. */
  serials: { get(): number; set(serial: number): void };
  fetchImpl?: typeof fetch;
  now?: () => number;
  log?: ChannelLog;
}

export class ChannelStore {
  private accepted: AcceptedFile | null = null;
  private loaded = false;
  private readonly serial = createSerialQueue();
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly opts: ChannelStoreOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.now = opts.now ?? Date.now;
  }

  /** The last file accepted, or null once it has expired. The first call reads the kept copy. */
  current(): ChannelFile | null {
    this.load();
    return this.accepted && !this.expired(this.accepted.file) ? this.accepted.file : null;
  }

  /** Runs after any refresh already in progress, so each compares against the last one's result. */
  refresh(): Promise<ChannelStatus> {
    return this.serial(async () => {
      this.load();
      const status = await this.refreshNow();
      this.log(status);
      return status;
    });
  }

  private async refreshNow(): Promise<ChannelStatus> {
    const { url, publicKeys, serials } = this.opts;
    const opened = await fetchEnvelope(url, publicKeys, this.fetchImpl);
    if (opened.ok === false) return opened.status;
    const offered = this.parse(opened.body);
    if (!offered) return 'invalid';
    const { file, body } = offered;
    if (Date.parse(file.issued) - this.now() > FUTURE_LIMIT_MS) return 'future';
    const kept = this.accepted;
    if (file.serial < Math.max(serials.get(), kept?.file.serial ?? 0)) return 'rollback';
    const same = kept !== null && kept.file.serial === file.serial;
    if (same && !kept.body.equals(body)) return 'reused-serial';
    if (this.expired(file)) return 'expired';
    // Stored before the file is used, so a file is never in use without its serial recorded.
    if (serials.get() !== file.serial) serials.set(file.serial);
    if (same) return 'unchanged';
    this.accepted = offered;
    await this.write(opened.bytes);
    return 'updated';
  }

  /** Reads the kept copy once. A missing one is no file, and one that isn't as signed is ignored. */
  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    let bytes: Buffer;
    try {
      bytes = readFileSync(this.path());
    } catch {
      return;
    }
    const opened = openEnvelope(bytes, this.opts.publicKeys);
    const kept = opened.ok === true ? this.parse(opened.body) : null;
    if (kept && kept.file.serial >= this.opts.serials.get()) this.accepted = kept;
    else this.opts.log?.('kept update channel file ignored', { channel: this.opts.channel });
  }

  private parse(body: Buffer): AcceptedFile | null {
    try {
      const parsed = parseChannelFile(JSON.parse(body.toString('utf8')), this.opts.channel);
      return parsed && { ...parsed, body };
    } catch {
      return null;
    }
  }

  private expired(file: ChannelFile): boolean {
    return this.now() >= Date.parse(file.expires);
  }

  private path(): string {
    return join(this.opts.dir, `${this.opts.channel}-channel.json`);
  }

  /** Keeps the file as fetched. A disk that refuses it costs only the copy for the next start. */
  private async write(bytes: Uint8Array): Promise<void> {
    try {
      await mkdir(this.opts.dir, { recursive: true });
      await writeFileAtomic(this.path(), bytes);
    } catch (error) {
      this.opts.log?.('update channel file not kept', { channel: this.opts.channel, errorName: errorName(error) });
    }
  }

  private log(status: ChannelStatus): void {
    const { file, dropped = [] } = this.accepted ?? {};
    this.opts.log?.('update channel file', { channel: this.opts.channel, status, serial: file?.serial ?? null, dropped });
  }
}
