import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InferenceChainEntry } from '../../../shared/types/inferenceChain';
import { poolState } from '../../__tests__/confidentialFixtures';
import { runningCircles } from '../../__tests__/circleFixtures';

const SYSTEMS = [
  ['macOS', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36', 'Mac'],
  ['Windows', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36', 'computer'],
  ['Linux', 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36', 'computer'],
] as const;

const LOCAL: InferenceChainEntry = { slot: 'local', modelId: 'qwen3:8b' };

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.resetModules();
});

/** Every place that names a local route's zone uses the same words, so no screen mixes terms. */
describe('zone wording', () => {
  it.each(SYSTEMS)('names the computer one way on %s', async (_name, userAgent, noun) => {
    vi.resetModules();
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(userAgent);
    const [{ wordsZones, toolRoutes }, { describeChainEntry }, { describeStackRow }, { ZoneRing }, { ZonesHelpSheet }, { poolContext }] =
      await Promise.all([
        import('../chat/composerZones'),
        import('../inference/entries'),
        import('../inference/stackRow'),
        import('../chat/ZoneRing'),
        import('../chat/ZonesHelpSheet'),
        import('../inference/useConfidentialState'),
      ]);
    const ctx = {
      slots: { local: { configured: true, modelId: 'qwen3:8b', endpointUrl: 'http://localhost:11434/v1' } },
      circles: runningCircles(),
      pools: poolContext(poolState()),
      poolFloor: 'B' as const,
    };
    expect(wordsZones([LOCAL], ctx, null)?.next).toMatchObject({
      short: `on this ${noun}`,
      destination: `This ${noun}`,
      reason: `The model runs on this ${noun}.`,
    });
    expect(toolRoutes(['mcp__boundary__clipboard_read'])[0].destination).toBe(`This ${noun}`);
    expect(describeChainEntry(LOCAL, ctx).source).toBe(`On this ${noun}`);
    expect(describeStackRow(LOCAL, ctx, null).pill.label).toBe(`On this ${noun}`);
    render(
      <>
        <ZoneRing zone="inside" onThisMac />
        <ZonesHelpSheet open onClose={vi.fn()} />
      </>
    );
    expect(screen.getByRole('img', { name: `Inside, on this ${noun}`, hidden: true })).toBeTruthy();
    expect(document.body.textContent).toContain(`A model on this ${noun} is inside`);
    if (noun === 'computer') expect(document.body.textContent).not.toMatch(/\bMac\b/);
  });
});
