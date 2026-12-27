import fs from 'node:fs';
import { load } from 'js-yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ caps: { hostFolders: true } as Record<string, boolean> }));

vi.mock('../../../stackHost/capabilities', () => ({
  hasStackCapability: (name: string) => h.caps[name] ?? true,
}));

import { resolveHermesProjectsOverlayPath, writeHermesProjectsOverlay } from '../hermesProjectsOverlay';
import { integrationKeysDir } from '../../../integrationKeys/integrationKeysFile';

type Overlay = { services: Record<string, { volumes: string[] }> };

beforeEach(() => {
  h.caps = { hostFolders: true };
  fs.rmSync(integrationKeysDir(), { recursive: true, force: true });
});

// The overlay lands in the userdata folder every test file shares; left there, other files'
// compose file lists pick it up.
afterEach(() => {
  fs.rmSync(resolveHermesProjectsOverlayPath(), { force: true });
  fs.rmSync(integrationKeysDir(), { recursive: true, force: true });
});

describe('writeHermesProjectsOverlay and the keys folder (ADR 0082 §4)', () => {
  it('creates the keys folder and mounts it when host folders bind', async () => {
    const file = await writeHermesProjectsOverlay([], [], { roots: [], shadows: [], shadowSource: '' });
    const doc = load(fs.readFileSync(file, 'utf8')) as Overlay;
    expect(doc.services['hermes-worker'].volumes).toEqual([`${integrationKeysDir()}:/opt/boundary/keys:ro`]);
    expect(fs.existsSync(`${integrationKeysDir()}/keys.env`)).toBe(true);
  });

  it("leaves it out on a host that can't bind this machine's folders", async () => {
    h.caps = { hostFolders: false };
    const file = await writeHermesProjectsOverlay([], [], { roots: [], shadows: [], shadowSource: '' });
    expect(fs.readFileSync(file, 'utf8')).not.toContain('/opt/boundary/keys');
  });
});
