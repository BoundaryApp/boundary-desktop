import { describe, expect, it } from 'vitest';
import { assessAddonFit, type AddonHostFacts } from '../../../../shared/addonFit';
import type { AddonListing } from '../../../../shared/types/addons';
import { turnOffToFit } from '../turnOffToFit';
import { actualListing, bitwardenListing, lightragListing, listing, n8nListing, vikunjaListing } from './addonFixtures';

const withFacts = (base: AddonListing, facts: Partial<AddonHostFacts>): AddonListing => {
  const all = { ...base.facts, ...facts };
  return { ...base, facts: all, fit: assessAddonFit(base.entry, all) };
};

describe('turnOffToFit', () => {
  // A 16 GB Mac spares 12 GB at most, and the engine is there already.
  const full = { hostMiB: 16384, engineMiB: 12288 };
  const on = [actualListing(true), n8nListing(true), listing({}, true)];

  it('names the smallest add-on that frees enough', () => {
    // 800 MiB short: Actual (640) isn't enough, n8n (1024) is, and Twenty would be more than needed.
    const short = withFacts(lightragListing(), { ...full, usedMiB: 10016 });
    expect(turnOffToFit(short, [short, ...on])).toEqual({ kind: 'turn-off', names: ['n8n'], reserveMiB: 1024, thenRoom: false });
  });

  it('names several, largest first, when no single one is enough', () => {
    const short = withFacts(lightragListing(), { ...full, usedMiB: 12216 });
    expect(turnOffToFit(short, [short, ...on])).toEqual({
      kind: 'turn-off',
      names: ['Twenty CRM', 'n8n'],
      reserveMiB: 3232,
      thenRoom: false,
    });
  });

  it('says none would do, whether or not any is on', () => {
    const short = withFacts(lightragListing(), { ...full, usedMiB: 11000 });
    expect(turnOffToFit(short, [short, bitwardenListing(true)])).toEqual({ kind: 'wont-fit', others: true });
    expect(turnOffToFit(short, [short, n8nListing()])).toEqual({ kind: 'wont-fit', others: false });
  });

  it('leaves out a stopped add-on, which uses no memory', () => {
    const short = withFacts(lightragListing(), { ...full, usedMiB: 10016 });
    expect(turnOffToFit(short, [short, { ...n8nListing(true), stopped: true }])).toEqual({ kind: 'wont-fit', others: false });
  });

  it('counts what the engine can grow to, and says it still has to grow', () => {
    // 8 GB engine that can reach 12: 800 MiB over that, so n8n off and then Make room.
    const short = withFacts(lightragListing(), { hostMiB: 16384, engineMiB: 11264, usedMiB: 10016 });
    expect(turnOffToFit(short, [short, ...on])).toMatchObject({ names: ['n8n'], thenRoom: true });
  });

  it('counts only the engine as it is on system Docker, and for an add-on that doesn’t make room', () => {
    const docker = withFacts(lightragListing(), { usedMiB: 10016, engineResizable: false });
    expect(turnOffToFit(docker, [docker, ...on])).toMatchObject({ names: ['n8n'], thenRoom: false });
    const lists = withFacts(vikunjaListing(), { usedMiB: 12200 });
    expect(turnOffToFit(lists, [lists, ...on])).toMatchObject({ names: ['Actual Budget'], thenRoom: false });
  });

  it('asks for nothing off when only the port or disk is in the way of making room', () => {
    const short = withFacts(listing(), { usedMiB: 10957, portInUse: true });
    expect(turnOffToFit(short, [short, ...on])).toEqual({ kind: 'room-later' });
  });
});
