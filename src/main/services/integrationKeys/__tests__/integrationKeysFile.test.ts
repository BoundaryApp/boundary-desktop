import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ placeholders: {} as Record<string, string> }));

vi.mock('../integrationKeyStore', () => ({
  integrationKeyPlaceholders: () => h.placeholders,
}));

import { resolveAssistantStackHome } from '../../assistant/assistantPaths';
import {
  ensureIntegrationKeysDir,
  integrationKeysDir,
  keysRouteUrl,
  renderKeysEnv,
  writeIntegrationKeysFile,
} from '../integrationKeysFile';

beforeEach(() => {
  h.placeholders = {};
  fs.rmSync(path.join(resolveAssistantStackHome(), 'integration-keys'), { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('renderKeysEnv', () => {
  it('writes the route URL then each placeholder, sorted', () => {
    const text = renderKeysEnv('http://host.docker.internal:4100/keys', { B_KEY: 'bdk_b', A_KEY: 'bdk_a' });
    const lines = text.split('\n');
    expect(lines[0]).toMatch(/^# /);
    expect(lines.slice(1)).toEqual([
      'BOUNDARY_KEYS_URL=http://host.docker.internal:4100/keys',
      'A_KEY=bdk_a',
      'B_KEY=bdk_b',
      '',
    ]);
  });

  it('leaves out the URL when the bridge has no port', () => {
    expect(renderKeysEnv(null, {})).not.toContain('BOUNDARY_KEYS_URL');
    expect(renderKeysEnv(null, {}).endsWith('\n')).toBe(true);
  });
});

describe('keysRouteUrl', () => {
  it('points at the bridge MCP port from the worker', () => {
    expect(keysRouteUrl(4100)).toBe('http://host.docker.internal:4100/keys');
  });
});

describe('writeIntegrationKeysFile', () => {
  it('writes keys.env in the stack home, readable by the worker', () => {
    h.placeholders = { EXAMPLE_KEY: 'bdk_x', 'bad-name': 'bdk_y', lower: 'bdk_z' };
    writeIntegrationKeysFile(4100);
    const dir = integrationKeysDir();
    expect(dir).toBe(path.join(resolveAssistantStackHome(), 'integration-keys'));
    const file = path.join(dir, 'keys.env');
    const text = fs.readFileSync(file, 'utf8');
    expect(text).toContain('BOUNDARY_KEYS_URL=http://host.docker.internal:4100/keys\n');
    expect(text).toContain('EXAMPLE_KEY=bdk_x\n');
    expect(text).not.toContain('bad-name');
    expect(text).not.toContain('lower=');
    if (process.platform !== 'win32') {
      expect(fs.statSync(file).mode & 0o777).toBe(0o644);
      expect(fs.statSync(dir).mode & 0o777).toBe(0o755);
    }
    expect(fs.readdirSync(dir)).toEqual(['keys.env']);
  });

  it('replaces the file atomically through a temp name', () => {
    const rename = vi.spyOn(fs, 'renameSync');
    writeIntegrationKeysFile(4100);
    expect(rename).toHaveBeenCalledTimes(1);
    const [from, to] = rename.mock.calls[0] as [string, string];
    expect(to).toBe(path.join(integrationKeysDir(), 'keys.env'));
    expect(path.dirname(from)).toBe(integrationKeysDir());
    expect(from).not.toBe(to);
  });

  it.runIf(process.platform !== 'win32')('keeps keys.env at 0644 whatever the umask or the old mode', () => {
    writeIntegrationKeysFile(4100);
    const file = path.join(integrationKeysDir(), 'keys.env');
    fs.chmodSync(file, 0o600);
    const umask = process.umask(0o077);
    try {
      writeIntegrationKeysFile(4200);
    } finally {
      process.umask(umask);
    }
    expect(fs.statSync(file).mode & 0o7777).toBe(0o644);
  });

  it('keeps the old file and leaves no temp file when the write fails', () => {
    writeIntegrationKeysFile(4100);
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw new Error('busy');
    });
    expect(() => writeIntegrationKeysFile(4200)).toThrow('busy');
    expect(fs.readFileSync(path.join(integrationKeysDir(), 'keys.env'), 'utf8')).toContain(':4100/keys');
    expect(fs.readdirSync(integrationKeysDir())).toEqual(['keys.env']);
  });

  it('ensureIntegrationKeysDir makes the folder with a URL-less file when none exists', () => {
    const dir = ensureIntegrationKeysDir();
    expect(fs.existsSync(path.join(dir, 'keys.env'))).toBe(true);
    // An existing file isn't overwritten: its URL stays until the bridge reports a port.
    writeIntegrationKeysFile(4200);
    ensureIntegrationKeysDir();
    expect(fs.readFileSync(path.join(dir, 'keys.env'), 'utf8')).toContain(':4200/keys');
  });
});
