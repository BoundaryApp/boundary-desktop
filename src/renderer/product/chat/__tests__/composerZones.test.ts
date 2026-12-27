import '../../../__tests__/asMac';
import { describe, expect, it } from 'vitest';
import type { InferenceChainEntry } from '../../../../shared/types/inferenceChain';
import type { PoolServedTurn } from '../../../../shared/types/inference';
import { BO, CIRCLE_KEY as CIRCLE, circleOffer, circleSnapshot, runningCircles } from '../../../__tests__/circleFixtures';
import { poolState } from '../../../__tests__/confidentialFixtures';
import { poolContext } from '../../inference/useConfidentialState';
import { toolRoutes, wordsFallbackCrossing, wordsZones, zoneLineParts, type ZoneContext } from '../composerZones';

const circles = runningCircles({
  providers: { [BO]: { private: false, trusted: true } },
  circles: [circleSnapshot({ name: 'Workshop', offers: [circleOffer({ models: [{ id: 'qwen3-8b', tools: true }] })] })],
});

function ctx(localUrl = 'http://localhost:11434/v1', overrides: Partial<ZoneContext> = {}): ZoneContext {
  return {
    slots: {
      local: { configured: true, modelId: 'qwen3:8b', endpointUrl: localUrl },
      openrouter: { configured: true, modelId: 'qwen/qwen3.8-27b' },
    },
    circles,
    pools: poolContext(poolState()),
    poolFloor: 'B',
    ...overrides,
  };
}

const LOCAL: InferenceChainEntry = { slot: 'local', modelId: 'qwen3:8b' };
const CLOUD: InferenceChainEntry = { slot: 'openrouter', modelId: 'qwen/qwen3.8-27b' };
const POOL: InferenceChainEntry = { slot: 'confidential', modelId: 'qwen' };
const SHARED: InferenceChainEntry = { slot: 'peer', modelId: 'qwen3-8b', peer: { circleId: CIRCLE, providerId: BO } };

function served(level: PoolServedTurn['level'], providerName = 'NEAR AI Cloud'): PoolServedTurn {
  return {
    at: '2026-12-09T10:00:00Z',
    windowStartedAt: null,
    modelId: 'qwen',
    providerId: 'near',
    providerName,
    level,
    moved: null,
    mixedProviders: false,
  };
}

describe('wordsZones', () => {
  it('puts a local slot on this Mac when the router reaches it on loopback', () => {
    for (const url of ['http://localhost:11434/v1', 'http://127.0.0.1:1234/v1', 'http://[::1]:8080/v1']) {
      expect(wordsZones([LOCAL], ctx(url), null)?.next).toMatchObject({ zone: 'inside', onThisMac: true, short: 'on this Mac' });
    }
  });

  it('counts a local slot on another host as another machine, which is outside', () => {
    expect(wordsZones([LOCAL], ctx('http://192.168.1.20:11434/v1'), null)?.next).toMatchObject({
      zone: 'outside',
      onThisMac: false,
      short: 'on another machine',
    });
  });

  it('names a cloud slot and a member’s shared model as outside', () => {
    expect(wordsZones([CLOUD], ctx(), null)?.next).toMatchObject({ zone: 'outside', short: 'OpenRouter' });
    expect(wordsZones([SHARED], ctx(), null)?.next).toMatchObject({ zone: 'outside', destination: 'Bo', short: 'shared by Bo' });
  });

  it('follows the provider serving the chat’s pool, and the lowest added level before one serves', () => {
    expect(wordsZones([POOL], ctx(), served('A', 'Privatemode'))?.next).toMatchObject({
      zone: 'inside',
      onThisMac: false,
      level: 'A',
      short: 'Privatemode, level A',
    });
    // Prem and NEAR AI are added at level B; Chutes (C) isn't added.
    expect(wordsZones([POOL], ctx(), null)?.next).toMatchObject({ zone: 'edge', level: 'B', short: 'a pool at level B or higher' });
  });

  it('starts at the first entry the router won’t skip', () => {
    const noLocal = ctx(undefined, { slots: { openrouter: { configured: true, modelId: 'qwen/qwen3.8-27b' } } });
    expect(wordsZones([LOCAL, CLOUD], noLocal, null)?.next.short).toBe('OpenRouter');
  });

  it('names the first fallback in a lower zone, and none in the same or a higher one', () => {
    expect(wordsZones([LOCAL, POOL, CLOUD], ctx(), null)?.fallback).toMatchObject({ zone: 'edge' });
    expect(wordsZones([CLOUD, LOCAL], ctx(), null)?.fallback).toBeNull();
    expect(wordsZones([LOCAL], ctx(), null)?.fallback).toBeNull();
  });

  it('has nothing to show for an empty stack', () => {
    expect(wordsZones([], ctx(), null)).toBeNull();
  });
});

describe('wordsFallbackCrossing', () => {
  it('names a fallback that moved the words outside', () => {
    const words = wordsZones([LOCAL, CLOUD], ctx(), null);
    expect(wordsFallbackCrossing(words, CLOUD, ctx())).toEqual({
      zone: 'outside',
      text: 'Local · qwen3:8b couldn’t answer. This reply went to OpenRouter · qwen3.8-27b: outside',
    });
  });

  it('uses the label the caller gives for a shared model', () => {
    const words = wordsZones([LOCAL], ctx(), null);
    expect(wordsFallbackCrossing(words, { slot: 'peer', modelId: 'qwen3-8b' }, ctx(), 'Bo’s qwen3-8b')?.text).toBe(
      'Local · qwen3:8b couldn’t answer. This reply went to Bo’s qwen3-8b: outside'
    );
  });

  it('says nothing for a fallback in the same zone or higher', () => {
    expect(wordsFallbackCrossing(wordsZones([CLOUD, LOCAL], ctx(), null), LOCAL, ctx())).toBeNull();
    expect(wordsFallbackCrossing(wordsZones([CLOUD], ctx(), null), CLOUD, ctx())).toBeNull();
    expect(wordsFallbackCrossing(null, CLOUD, ctx())).toBeNull();
  });
});

describe('toolRoutes', () => {
  it('groups outside tools by kind and inside tools together, outside first', () => {
    const routes = toolRoutes(['read_file', 'browser_exec', 'mcp__searxng__searxng_web_search', 'browser_cdp', 'memory']);
    expect(routes.map((route) => [route.name, route.zone, route.tools.length])).toEqual([
      ['Browser', 'outside', 2],
      ['Web search', 'outside', 1],
      ['Other tools', 'inside', 2],
    ]);
  });

  it('counts unknown tools as outside, one group per MCP server', () => {
    const routes = toolRoutes(['mcp__crm-main__find_people', 'mcp__crm-main__create_note', 'notes_sync']);
    expect(routes.map((route) => [route.name, route.zone, route.reason])).toEqual([
      ['crm-main tools', 'outside', 'Boundary doesn’t know where this tool sends data.'],
      ['notes_sync', 'outside', 'Boundary doesn’t know where this tool sends data.'],
    ]);
  });

  it('lists each distinct destination of a group once', () => {
    const [web] = toolRoutes(['mcp__searxng__searxng_web_search', 'web_search', 'mcp__searxng__searxng_search_suggestions']);
    expect(web.destination).toBe('Search engines, through your search gate; Web search services');
  });
});

describe('zoneLineParts', () => {
  const words = (url?: string) => wordsZones([LOCAL], ctx(url), null)!.next;

  it('collapses to Inside the boundary when every route is inside, keeping the dot', () => {
    expect(zoneLineParts(words(), toolRoutes(['read_file', 'memory']))).toEqual([
      { key: 'all', zone: 'inside', onThisMac: true, name: 'Inside the boundary', value: '' },
    ]);
    expect(zoneLineParts(words(), [])).toHaveLength(1);
  });

  it('sums the tools up in one part, counting tools rather than groups, with the lowest zone’s ring', () => {
    const parts = zoneLineParts(
      words(),
      toolRoutes(['read_file', 'memory', 'mcp__searxng__searxng_web_search', 'web_search', 'terminal'])
    );
    expect(parts.map((part) => [part.name, part.zone, part.value])).toEqual([
      ['Words', 'inside', 'inside, on this Mac'],
      ['Tools', 'outside', '3 outside, 2 inside'],
    ]);
  });

  it('names only the zones that have tools', () => {
    expect(zoneLineParts(words(), toolRoutes(['terminal'])).at(-1)?.value).toBe('1 outside');
  });

  it('doesn’t collapse when the words leave, even with every tool inside', () => {
    const cloud = wordsZones([CLOUD], ctx(), null)!.next;
    expect(zoneLineParts(cloud, toolRoutes(['memory'])).map((part) => [part.name, part.zone, part.value])).toEqual([
      ['Words', 'outside', expect.stringMatching(/^outside, /)],
      ['Tools', 'inside', '1 inside'],
    ]);
    expect(zoneLineParts(cloud, []).map((part) => part.name)).toEqual(['Words']);
  });

  it('never collapses on a tool list it couldn’t read', () => {
    expect(zoneLineParts(words(), null).map((part) => [part.name, part.zone, part.value])).toEqual([
      ['Words', 'inside', 'inside, on this Mac'],
      ['Tools', 'outside', 'not known'],
    ]);
  });
});
