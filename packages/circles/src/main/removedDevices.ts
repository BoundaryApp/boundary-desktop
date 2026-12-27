/**
 * Devices removed from each Circle, kept in `removed-devices.json` so one that was offline then
 * hears of it when it returns.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { CircleMemberRecord } from './circleOps';

export class RemovedDevices {
  private readonly file: string;
  /** Device keys by Circle key. */
  private readonly devices: Map<string, Set<string>>;

  constructor(storageDir: string) {
    this.file = path.join(storageDir, 'removed-devices.json');
    this.devices = this.load();
  }

  /**
   * Note who left a Circle's member list. A device that joins again comes off it; returns those,
   * whose connections must forget the notice they had.
   */
  track(key: string, before: CircleMemberRecord[], after: CircleMemberRecord[]): string[] {
    const removed = this.devices.get(key) ?? new Set<string>();
    const identities = new Set(after.map((member) => member.identity));
    const size = removed.size;
    for (const member of before) {
      if (!identities.has(member.identity)) removed.add(member.device);
    }
    const rejoined = after.map((member) => member.device).filter((device) => removed.delete(device));
    if (rejoined.length > 0 || removed.size !== size) {
      this.devices.set(key, removed);
      this.save();
    }
    return rejoined;
  }

  /** Forget a Circle. */
  drop(key: string): void {
    if (this.devices.delete(key)) this.save();
  }

  /** The Circles a device was removed from, by key. */
  pendingFor(device: string): string[] {
    return [...this.devices].filter(([, devices]) => devices.has(device)).map(([key]) => key);
  }

  private load(): Map<string, Set<string>> {
    try {
      const stored = JSON.parse(readFileSync(this.file, 'utf8')) as Record<string, string[]>;
      return new Map(Object.entries(stored).map(([key, devices]) => [key, new Set(devices)]));
    } catch {
      return new Map();
    }
  }

  private save(): void {
    const stored = Object.fromEntries([...this.devices].map(([circle, devices]) => [circle, [...devices]]));
    writeFileSync(this.file, JSON.stringify(stored));
  }
}
