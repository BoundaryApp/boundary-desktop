/**
 * Where a host folder appears inside the stack's Linux containers. Boundary binds coding
 * roots, context roots and their `.env` shadows at the same path inside the container, and
 * the stack reads those paths back as colon-separated lists (`HERMES_WRITE_SAFE_ROOT`,
 * `CODING_EXTRA_ROOTS`, `CONTEXT_EXTRA_ROOTS`).
 *
 * On macOS and Linux the container path is the host path. A Windows path can't be one: it
 * isn't a POSIX path and its drive letter's colon would split those lists. On Windows a host
 * path maps to `/mnt/<drive>/...`, the layout WSL2 uses for the same folders.
 */

const WINDOWS_DRIVE_PATH = /^([A-Za-z]):(?:[\\/]+(.*))?$/;
const STACK_DRIVE_PATH = /^\/mnt\/([a-z])(?:\/(.*))?$/;

export function stackPathForHost(hostPath: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return hostPath;
  const match = WINDOWS_DRIVE_PATH.exec(hostPath);
  if (!match) return hostPath.replace(/\\/g, '/');
  const rest = (match[2] ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
  return `/mnt/${match[1].toLowerCase()}${rest ? `/${rest}` : ''}`;
}

/**
 * Whether a host path can go in the stack's lists and a bind, judged as the containers see it: a
 * Windows drive letter's colon is gone by then, any other colon splits a list or a bind, and a
 * line break splits `.env`.
 */
export function fitsStackList(hostPath: string, platform: NodeJS.Platform = process.platform): boolean {
  return !/[:\n\r]/.test(stackPathForHost(hostPath, platform));
}

/** The host path for a path `stackPathForHost` produced. Other paths come back unchanged. */
export function hostPathForStack(stackPath: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return stackPath;
  const match = STACK_DRIVE_PATH.exec(stackPath);
  if (!match) return stackPath;
  return `${match[1].toUpperCase()}:\\${(match[2] ?? '').replace(/\//g, '\\')}`;
}
