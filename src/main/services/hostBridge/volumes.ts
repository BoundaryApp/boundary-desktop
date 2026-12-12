/**
 * Which volume a path is on, for deciding whether an original can be cloned or must be copied.
 * A path's volume is found by matching its `stat.dev` against each mount point's `stat.dev`, not by
 * path prefix: firmlinks put `/Users` on the data volume while `/` is the sealed system volume.
 */
import { execFile } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import path from 'node:path';

export interface VolumeInfo {
  mountPoint: string;
  fsType: string;
  network: boolean;
  dev: number;
}

const NETWORK_TYPES = new Set([
  // macOS
  'smbfs',
  'afpfs',
  'nfs',
  'webdav',
  // Linux
  'nfs4',
  'cifs',
  'smb3',
  'fuse.sshfs',
  '9p',
  'ceph',
  'glusterfs',
  'davfs',
  'fuse.rclone',
]);
const CACHE_MS = 30_000;

/** Reads `<source> on <mountpoint> (<type>, <options>…)` lines from `/sbin/mount`. */
export function parseMountOutput(text: string): { mountPoint: string; fsType: string }[] {
  const out: { mountPoint: string; fsType: string }[] = [];
  for (const line of text.split('\n')) {
    const m = /^(.+?) on (.+) \(([^,()]+)(?:,[^()]*)?\)$/.exec(line.trimEnd());
    if (m) out.push({ mountPoint: m[2], fsType: m[3].trim() });
  }
  return out;
}

/** `\040`-style octal escapes in `/proc/self/mountinfo` fields. */
function unescapeMountField(field: string): string {
  return field.replace(/\\([0-7]{3})/g, (_m, octal: string) => String.fromCharCode(parseInt(octal, 8)));
}

/**
 * Reads Linux's `/proc/self/mountinfo`: `<id> <parent> <maj:min> <root> <mountpoint> <options>
 * [optional fields…] - <type> <source> <super options>`.
 */
export function parseMountinfo(text: string): { mountPoint: string; fsType: string }[] {
  const out: { mountPoint: string; fsType: string }[] = [];
  for (const line of text.split('\n')) {
    const fields = line.trim().split(' ');
    const dash = fields.indexOf('-');
    if (fields.length < 5 || dash < 6 || dash + 1 >= fields.length) continue;
    out.push({ mountPoint: unescapeMountField(fields[4]), fsType: fields[dash + 1] });
  }
  return out;
}

interface MountEntry {
  mountPoint: string;
  fsType: string;
  dev: number;
}

let cache: { at: number; entries: MountEntry[] } | null = null;

export interface VolumeDeps {
  stat?: (p: string) => Promise<{ dev: number }>;
  /** The mount table text: `/sbin/mount` output on macOS, `/proc/self/mountinfo` on Linux. */
  runMount?: () => Promise<string>;
  platform?: NodeJS.Platform;
  /** Per-stat limit for mount points; a stale network mount can block forever. Default 2000. */
  statTimeoutMs?: number;
}

function runMount(platform: NodeJS.Platform): Promise<string> {
  if (platform === 'linux') return fsp.readFile('/proc/self/mountinfo', 'utf8');
  return new Promise((resolve, reject) => {
    execFile('/sbin/mount', [], { maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

/** Resolves to null on error or when `ms` pass first. */
function statWithin(stat: (p: string) => Promise<{ dev: number }>, p: string, ms: number): Promise<number | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    stat(p).then(
      (st) => {
        clearTimeout(timer);
        resolve(st.dev);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

async function mountTable(deps: VolumeDeps): Promise<MountEntry[]> {
  const now = Date.now();
  if (cache && now - cache.at < CACHE_MS) return cache.entries;
  const platform = deps.platform ?? process.platform;
  const text = await (deps.runMount ?? (() => runMount(platform)))();
  const parsed = platform === 'linux' ? parseMountinfo(text) : parseMountOutput(text);
  const stat = deps.stat ?? ((p: string) => fsp.stat(p));
  const devs = await Promise.all(parsed.map((m) => statWithin(stat, m.mountPoint, deps.statTimeoutMs ?? 2000)));
  const entries: MountEntry[] = [];
  parsed.forEach((m, i) => {
    const dev = devs[i];
    if (dev !== null) entries.push({ ...m, dev });
  });
  cache = { at: now, entries };
  return entries;
}

/** Test hook: forget the cached mount table. */
export function resetVolumeCache(): void {
  cache = null;
}

/** `stat` of the path, or of its nearest existing ancestor when it doesn't exist yet. */
async function statNearest(stat: (p: string) => Promise<{ dev: number }>, p: string): Promise<{ dev: number }> {
  let current = path.resolve(p);
  for (;;) {
    try {
      return await stat(current);
    } catch (err) {
      const parent = path.dirname(current);
      if (parent === current) throw err;
      current = parent;
    }
  }
}

/**
 * The path is statted first, then the mount points, each within a time limit (a mount that
 * doesn't answer is skipped). A path whose device matches no answering mount is reported as
 * `network: true`, because a mount that hangs is a network mount.
 */
export async function volumeOf(p: string, deps: VolumeDeps = {}): Promise<VolumeInfo> {
  const { dev } = await statNearest(deps.stat ?? ((q: string) => fsp.stat(q)), p);
  const entries = await mountTable(deps);
  let best: MountEntry | null = null;
  for (const e of entries) {
    if (e.dev !== dev) continue;
    if (!best || e.mountPoint.length > best.mountPoint.length) best = e;
  }
  if (!best) return { mountPoint: '/', fsType: 'unknown', network: true, dev };
  return { mountPoint: best.mountPoint, fsType: best.fsType, network: NETWORK_TYPES.has(best.fsType), dev };
}
