import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomicSync } from '../../fsAtomic';
import { resolveAssistantStackHome } from '../assistant/assistantPaths';
import { validKeyName } from '../../../shared/integrationKeyHost';
import { integrationKeyPlaceholders } from './integrationKeyStore';

/**
 * `keys.env` (ADR 0082 §4): the route's URL and one placeholder per key, in a folder the
 * projects overlay mounts read-only into `hermes-worker`. The file holds no key.
 */

export const INTEGRATION_KEYS_CONTAINER_DIR = '/opt/boundary/keys';
const KEYS_FILE = 'keys.env';

export function integrationKeysDir(): string {
  return path.join(resolveAssistantStackHome(), 'integration-keys');
}

export function keysRouteUrl(mcpPort: number): string {
  return `http://host.docker.internal:${mcpPort}/keys`;
}

export function renderKeysEnv(url: string | null, placeholders: Record<string, string>): string {
  const lines = ['# Written by Boundary. Placeholders only; Boundary adds the keys (ADR 0082).'];
  if (url) lines.push(`BOUNDARY_KEYS_URL=${url}`);
  for (const name of Object.keys(placeholders).sort()) {
    if (validKeyName(name)) lines.push(`${name}=${placeholders[name]}`);
  }
  return `${lines.join('\n')}\n`;
}

function makeDir(): string {
  const dir = integrationKeysDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  // mkdirSync's mode is masked by umask and ignored for an existing folder.
  fs.chmodSync(dir, 0o755);
  return dir;
}

/** Rewrite `keys.env`. `mcpPort` null leaves the URL out (bridge not running). */
export function writeIntegrationKeysFile(mcpPort: number | null): void {
  const dir = makeDir();
  const text = renderKeysEnv(mcpPort === null ? null : keysRouteUrl(mcpPort), integrationKeyPlaceholders());
  writeFileAtomicSync(path.join(dir, KEYS_FILE), text, { mode: 0o644 });
}

/**
 * The folder the overlay binds, created with a file in it: Podman refuses a missing bind
 * source, and the mount must exist before the first key so a new key needs no recreate.
 */
export function ensureIntegrationKeysDir(): string {
  const dir = makeDir();
  if (!fs.existsSync(path.join(dir, KEYS_FILE))) writeIntegrationKeysFile(null);
  return dir;
}
