import { describe, expect, it } from 'vitest';
import {
  crossingVerdict,
  mcpToolParts,
  isLowerZone,
  knownToolNames,
  lowerZoneFallback,
  modelRouteZone,
  poolLowestLevel,
  toolZone,
  UNKNOWN_TOOL_REASON,
  zoneForLevel,
} from '../boundaryZones';

describe('modelRouteZone', () => {
  it('puts a model on this Mac inside with the dot', () => {
    expect(modelRouteZone({ kind: 'local', machine: 'this-mac' })).toMatchObject({ zone: 'inside', onThisMac: true });
  });

  it('puts a model on the user’s own machine inside without the dot', () => {
    expect(modelRouteZone({ kind: 'local', machine: 'own-machine' })).toMatchObject({
      zone: 'inside',
      onThisMac: false,
    });
  });

  it('puts a local model on a machine it can’t place outside', () => {
    expect(modelRouteZone({ kind: 'local', machine: 'other-machine' })).toMatchObject({
      zone: 'outside',
      onThisMac: false,
    });
  });

  it('puts a cloud slot outside, named', () => {
    expect(modelRouteZone({ kind: 'cloud', name: 'OpenRouter' })).toMatchObject({
      zone: 'outside',
      onThisMac: false,
      destination: 'OpenRouter',
    });
  });

  it('puts a shared model outside, named by the member', () => {
    expect(modelRouteZone({ kind: 'peer', member: 'Sam' })).toMatchObject({ zone: 'outside', destination: 'Sam' });
  });

  it.each([
    ['A', 'inside'],
    ['B', 'edge'],
    ['C', 'outside'],
  ] as const)('follows the answering provider at level %s', (level, zone) => {
    const verdict = modelRouteZone({ kind: 'pool', provider: { name: 'Prov', level }, floor: 'C', addedLevels: ['A'] });
    expect(verdict).toMatchObject({ zone, onThisMac: false, destination: 'Prov' });
  });

  describe('a pool before it has a provider (study decision 5)', () => {
    it('shows the floor when no added provider is known', () => {
      expect(modelRouteZone({ kind: 'pool', provider: null, floor: 'B' }).zone).toBe('edge');
      expect(modelRouteZone({ kind: 'pool', provider: null, floor: 'A', addedLevels: [] }).zone).toBe('inside');
    });

    it('shows the lowest added level that meets the floor', () => {
      expect(modelRouteZone({ kind: 'pool', provider: null, floor: 'C', addedLevels: ['A', 'B'] }).zone).toBe('edge');
      expect(modelRouteZone({ kind: 'pool', provider: null, floor: 'C', addedLevels: ['A', 'C'] }).zone).toBe('outside');
    });

    it('ignores added providers below the floor', () => {
      expect(modelRouteZone({ kind: 'pool', provider: null, floor: 'A', addedLevels: ['A', 'B', 'C'] }).zone).toBe(
        'inside'
      );
    });

    it('falls back to the floor when every added provider is below it', () => {
      expect(modelRouteZone({ kind: 'pool', provider: null, floor: 'B', addedLevels: ['C'] }).zone).toBe('edge');
    });

    it('never claims more than the floor when providers rank higher', () => {
      expect(poolLowestLevel('B', ['A'])).toBe('A');
      expect(poolLowestLevel('B')).toBe('B');
    });
  });
});

describe('the computer Boundary runs on', () => {
  it('is named for the caller’s system in model and tool routes', () => {
    const local = { kind: 'local', machine: 'this-mac' } as const;
    expect(modelRouteZone(local)).toMatchObject({ destination: 'This Mac', reason: 'The model runs on this Mac.' });
    expect(modelRouteZone(local, 'this computer')).toMatchObject({
      onThisMac: true,
      destination: 'This computer',
      reason: 'The model runs on this computer.',
    });
    expect(toolZone('mcp__boundary__clipboard_read')).toMatchObject({
      destination: 'This Mac',
      reason: 'Boundary runs this tool on this Mac.',
    });
    expect(toolZone('mcp__boundary__clipboard_read', undefined, 'this computer')).toMatchObject({
      onThisMac: true,
      destination: 'This computer',
      reason: 'Boundary runs this tool on this computer.',
    });
    expect(toolZone('read_file', undefined, 'this computer').destination).toBe('Your stack');
  });
});

describe('zone order', () => {
  it('ranks inside, edge, outside', () => {
    expect(isLowerZone('edge', 'inside')).toBe(true);
    expect(isLowerZone('outside', 'edge')).toBe(true);
    expect(isLowerZone('inside', 'outside')).toBe(false);
    expect(isLowerZone('edge', 'edge')).toBe(false);
  });

  it('maps levels to zones', () => {
    expect(['A', 'B', 'C'].map((level) => zoneForLevel(level as 'A' | 'B' | 'C'))).toEqual([
      'inside',
      'edge',
      'outside',
    ]);
  });
});

describe('lowerZoneFallback', () => {
  it('finds the first later entry in a lower zone', () => {
    expect(lowerZoneFallback(['inside', 'inside', 'outside', 'edge'], 0)).toBe(2);
    expect(lowerZoneFallback(['inside', 'edge', 'outside'], 0)).toBe(1);
  });

  it('names nothing when later entries are as far in or further', () => {
    expect(lowerZoneFallback(['edge', 'inside', 'edge'], 0)).toBe(-1);
    expect(lowerZoneFallback(['outside', 'outside'], 0)).toBe(-1);
  });

  it('looks only after the answering entry', () => {
    expect(lowerZoneFallback(['outside', 'inside', 'inside'], 1)).toBe(-1);
  });

  it('handles an answering index past the chain', () => {
    expect(lowerZoneFallback(['inside'], 3)).toBe(-1);
  });
});

describe('toolZone', () => {
  it('puts a tool missing from the table outside with the unknown reason', () => {
    expect(toolZone('notes_sync')).toEqual({
      name: 'notes_sync',
      kind: 'unknown',
      zone: 'outside',
      onThisMac: false,
      destination: 'Unknown',
      reason: UNKNOWN_TOOL_REASON,
      host: null,
    });
    expect(toolZone('mcp__someaddon__do_thing').zone).toBe('outside');
  });

  it('doesn’t treat object prototype names as known tools', () => {
    expect(toolZone('constructor').kind).toBe('unknown');
    expect(toolZone('toString').kind).toBe('unknown');
  });

  it('matches MCP tools by their full Hermes name only', () => {
    expect(toolZone('searxng_web_search').kind).toBe('unknown');
    expect(toolZone('mcp__searxng__searxng_web_search')).toMatchObject({ kind: 'web-search', zone: 'outside' });
  });

  it('puts stack tools inside without the dot', () => {
    for (const name of ['read_file', 'memory', 'session_search', 'kanban_create', 'cronjob_manage']) {
      expect(toolZone(name)).toMatchObject({ kind: 'stack', zone: 'inside', onThisMac: false });
    }
  });

  it('puts host bridge tools inside with the dot', () => {
    expect(toolZone('mcp__boundary__clipboard_read')).toMatchObject({ kind: 'mac', zone: 'inside', onThisMac: true });
  });

  it('counts commands as outside (ADR 0081 §7)', () => {
    for (const name of ['terminal', 'process_manage', 'execute_code', 'mcp__boundary__host_run']) {
      expect(toolZone(name)).toMatchObject({ kind: 'commands', zone: 'outside' });
    }
  });

  it('puts the browser, image, speech and vision tools outside', () => {
    expect(toolZone('browser_exec').kind).toBe('browser');
    expect(toolZone('image_generate').zone).toBe('outside');
    expect(toolZone('text_to_speech').zone).toBe('outside');
    expect(toolZone('vision_analyze').zone).toBe('outside');
  });

  it('only ever marks stack and Mac tools inside', () => {
    for (const name of knownToolNames()) {
      const verdict = toolZone(name);
      if (verdict.zone !== 'outside') expect(['stack', 'mac']).toContain(verdict.kind);
    }
  });

  describe('page read hosts (study decision 8)', () => {
    it('takes the host from the URL argument', () => {
      expect(toolZone('mcp__searxng__web_url_read', { url: 'https://example.com/a/b?q=secret#x' }).host).toBe(
        'example.com'
      );
      expect(toolZone('kanban_attach_url', { url: 'http://files.example.org/f.pdf' }).host).toBe('files.example.org');
      expect(toolZone('mcp__boundary__open_url', { url: 'https://example.net' }).host).toBe('example.net');
    });

    it('returns no host for a missing, malformed or non-web URL', () => {
      expect(toolZone('mcp__searxng__web_url_read').host).toBeNull();
      expect(toolZone('mcp__searxng__web_url_read', { url: 'not a url' }).host).toBeNull();
      expect(toolZone('mcp__searxng__web_url_read', { url: 'file:///etc/passwd' }).host).toBeNull();
      expect(toolZone('mcp__searxng__web_url_read', { url: 42 }).host).toBeNull();
    });

    it('never carries other arguments into the verdict', () => {
      const verdict = toolZone('mcp__searxng__web_url_read', {
        url: 'https://example.com/private-path?token=abc',
        note: 'secret words',
      });
      const text = JSON.stringify(verdict);
      expect(text).not.toContain('private-path');
      expect(text).not.toContain('abc');
      expect(text).not.toContain('secret words');
      expect(toolZone('mcp__searxng__searxng_web_search', { query: 'secret words' }).host).toBeNull();
      expect(JSON.stringify(toolZone('mcp__searxng__searxng_web_search', { query: 'secret words' }))).not.toContain(
        'secret'
      );
    });
  });
});

describe('mcpToolParts', () => {
  it('splits an MCP tool name into its server and tool', () => {
    expect(mcpToolParts('mcp__my_notes__sync__all')).toEqual({ server: 'my_notes', tool: 'sync__all' });
  });

  it.each(['terminal', 'mcp__notes', 'mcp__notes__', 'mcp____sync'])('reads no server from %s', (name) => {
    expect(mcpToolParts(name)).toBeNull();
  });
});

describe('crossingVerdict', () => {
  it.each(['read_file', 'mcp__boundary__clipboard_read'])('gives none for %s, which stays inside', (name) => {
    expect(crossingVerdict(name)).toBeNull();
  });

  it('gives the verdict of a tool that reached past the inside, known or not', () => {
    const args = { url: 'https://example.com/a' };
    expect(crossingVerdict('mcp__searxng__web_url_read', args)).toEqual(
      toolZone('mcp__searxng__web_url_read', args)
    );
    expect(crossingVerdict('notes_sync', null)).toEqual(toolZone('notes_sync'));
  });
});
