import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { localStackFiles } from '../../stackHost/localStackHost';
import { projectEnvViaFiles } from '../projectEnv';
import { readImagePins, syncStackImagePins } from '../stackImagePins';

// Shaped like the stack's .env at v0.3.1 and .env.example at v0.3.3.
const OLD_ENV = [
  'NEO4J_PASSWORD=secret',
  'N8N_IMAGE=n8nio/n8n:1.107.4',
  'CALDAV_MCP_IMAGE=ghcr.io/gelse/caldav-mcp:v0.1.0',
  'LIGHTRAG_IMAGE=ghcr.io/hkuds/lightrag:v1.4.9.3',
  'SEARXNG_IMAGE=docker.io/searxng/searxng:2026.8.11-e8e710e42',
  'HERMES_AGENT_IMAGE_TAG=v2026.9.14',
  'HERMES_WEBUI_IMAGE_TAG=0.52.113',
  'HERMES_TERMINAL_BACKEND=ssh',
  '',
].join('\n');

const NEW_EXAMPLE = [
  '### Image pins',
  'N8N_IMAGE=n8nio/n8n:2.43.7',
  'LIGHTRAG_IMAGE=ghcr.io/hkuds/lightrag:v1.5.7',
  'SEARXNG_IMAGE=docker.io/searxng/searxng:2026.8.11-e8e710e42',
  'VIKUNJA_PROXY_IMAGE=nginx:1.30.6-alpine',
  'HERMES_AGENT_IMAGE_TAG=v0.22.2',
  'HERMES_WEBUI_IMAGE_TAG=0.52.458',
  '# IMAGE_PREFIX=assistant',
  '# OPENCODE_IMAGE=commented-out',
  'NEO4J_PASSWORD=change-me',
  '',
].join('\n');

describe('stackImagePins', () => {
  let dir: string | null = null;
  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  /** A project holding these files: `sync` runs the sync on it, and `env` reads its `.env`. */
  function project(envContents: string, exampleContents: string) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stack-pins-'));
    dir = root;
    fs.writeFileSync(path.join(root, '.env'), envContents);
    fs.writeFileSync(path.join(root, '.env.example'), exampleContents);
    const files = localStackFiles({ stackRoot: root, userContentRoot: () => root });
    return {
      sync: () => syncStackImagePins(files, projectEnvViaFiles(files)),
      env: () => fs.readFileSync(path.join(root, '.env'), 'utf8'),
    };
  }

  it('reads only set image keys', () => {
    expect([...readImagePins(NEW_EXAMPLE).keys()]).toEqual([
      'N8N_IMAGE',
      'LIGHTRAG_IMAGE',
      'SEARXNG_IMAGE',
      'VIKUNJA_PROXY_IMAGE',
      'HERMES_AGENT_IMAGE_TAG',
      'HERMES_WEBUI_IMAGE_TAG',
    ]);
  });

  it('moves every image pin to the example and drops retired ones, and reports whether it changed', async () => {
    const { sync, env } = project(OLD_ENV, NEW_EXAMPLE);
    expect(await sync()).toBe(true);
    const next = env();
    const pins = readImagePins(next);
    expect(pins.get('N8N_IMAGE')).toBe('n8nio/n8n:2.43.7');
    expect(pins.get('LIGHTRAG_IMAGE')).toBe('ghcr.io/hkuds/lightrag:v1.5.7');
    expect(pins.get('HERMES_AGENT_IMAGE_TAG')).toBe('v0.22.2');
    expect(pins.get('HERMES_WEBUI_IMAGE_TAG')).toBe('0.52.458');
    expect(pins.get('VIKUNJA_PROXY_IMAGE')).toBe('nginx:1.30.6-alpine');
    expect(pins.has('CALDAV_MCP_IMAGE')).toBe(false);
    expect(pins.has('OPENCODE_IMAGE')).toBe(false);
    // Secrets and other settings are left alone.
    expect(next).toContain('NEO4J_PASSWORD=secret\n');
    expect(next).toContain('HERMES_TERMINAL_BACKEND=ssh\n');
    expect(await sync()).toBe(false);
    expect(env()).toBe(next);
  });

  it('changes nothing when the example has no image pins', async () => {
    const { sync, env } = project(OLD_ENV, 'NEO4J_PASSWORD=x\n');
    expect(await sync()).toBe(false);
    expect(env()).toBe(OLD_ENV);
  });
});
