import { describe, expect, it } from 'vitest';
import type { StackCommands, StackFiles } from '../../stackHost/types';
import type { StackScripts } from '../addonInstances';
import { endpointUsable, readShareableAddons, type ShareableAddon } from '../addonShare';
import { LIST_ENTRIES, manifestText } from './shareFixtures';

/** A `runScript` that prints `list` as `addon.sh list --json`'s output, counting its runs. */
function listStack(list: unknown[], code = 0): { stack: StackScripts; runs: string[][] } {
  const runs: string[][] = [];
  const runScript: StackCommands['runScript'] = async (_script, args, options) => {
    runs.push(args);
    options.onStdout?.(JSON.stringify(list));
    return code;
  };
  return { stack: { runScript, env: {} }, runs };
}

/** Stack files with each add-on's manifest, and `extra` paths. */
const stackFiles = (extra: Record<string, string> = {}, manifest = manifestText): StackFiles =>
  ({
    readText: async (_location: string, relPath: string) => {
      if (relPath in extra) return extra[relPath];
      const m = /^addons\/([a-z0-9-]+)\/addon\.json$/.exec(relPath);
      return m ? manifest(m[1]) : null;
    },
  }) as unknown as StackFiles;

const TWENTY: ShareableAddon = {
  id: 'twenty',
  entryName: 'crm-{slug}',
  levels: ['read', 'write'],
  forward: { methods: ['POST'], path: '', query: ['mode'], headers: { request: [], response: [] } },
  handout: true,
  keys: 'member',
  memberKeys: {
    create: ['scripts/crm.sh', 'key', 'create', '--json'],
    revoke: ['scripts/crm.sh', 'key', 'revoke', '--json'],
    list: ['scripts/crm.sh', 'key', 'list', '--json'],
  },
  listens: false,
};

const ACTUAL: ShareableAddon = {
  id: 'actual',
  entryName: 'budget-{slug}',
  levels: ['read', 'write'],
  forward: {
    methods: ['POST', 'GET', 'DELETE'],
    path: '',
    query: [],
    headers: { request: ['mcp-session-id'], response: ['mcp-session-id'] },
  },
  handout: false,
  keys: 'instance',
  memberKeys: null,
  listens: true,
};

const VIKUNJA: ShareableAddon = {
  id: 'vikunja',
  entryName: 'todos-{slug}',
  levels: ['read', 'write'],
  forward: { methods: ['POST'], path: '', query: [], headers: { request: [], response: [] } },
  handout: true,
  keys: 'member',
  memberKeys: {
    create: ['scripts/todo.sh', 'key', 'create', '--json'],
    revoke: ['scripts/todo.sh', 'key', 'revoke', '--json'],
    list: ['scripts/todo.sh', 'key', 'list', '--json'],
  },
  listens: false,
};

describe('readShareableAddons', () => {
  it('reads the v0.3.21 share blocks of Twenty, Actual and Vikunja in one list run', async () => {
    const { stack, runs } = listStack(Object.values(LIST_ENTRIES));
    const addons = await readShareableAddons(stack, stackFiles());
    expect(addons).toEqual([TWENTY, ACTUAL, VIKUNJA]);
    expect(runs).toEqual([['list', '--json']]);
  });

  it('leaves out an add-on whose share block has neither memberKeys nor auth', async () => {
    const { memberKeys: _keys, ...share } = LIST_ENTRIES.vikunja.share as Record<string, unknown>;
    const { stack } = listStack([{ ...LIST_ENTRIES.vikunja, share }, LIST_ENTRIES.twenty]);
    expect((await readShareableAddons(stack, stackFiles())).map((a) => a.id)).toEqual(['twenty']);
  });

  it('leaves out an add-on whose manifest has no instances name', async () => {
    const { stack } = listStack([LIST_ENTRIES.actual, LIST_ENTRIES.twenty]);
    const manifest = (id: string) => (id === 'actual' ? JSON.stringify({ mcp: { url: 'http://x' } }) : manifestText(id));
    expect((await readShareableAddons(stack, stackFiles({}, manifest))).map((a) => a.id)).toEqual(['twenty']);
  });

  it('leaves out an add-on whose manifest is missing', async () => {
    const { stack } = listStack([LIST_ENTRIES.actual, LIST_ENTRIES.twenty]);
    const manifest = (id: string) => (id === 'actual' ? null : manifestText(id));
    expect((await readShareableAddons(stack, stackFiles({}, manifest))).map((a) => a.id)).toEqual(['twenty']);
  });

  it('leaves out an add-on whose forward rules are not valid', async () => {
    const share = { ...(LIST_ENTRIES.vikunja.share as Record<string, unknown>), forward: { methods: ['GET'] } };
    const { stack } = listStack([{ ...LIST_ENTRIES.vikunja, share }]);
    expect(await readShareableAddons(stack, stackFiles())).toEqual([]);
  });

  it('offers only read for a share block whose levels lack write', async () => {
    const share = { ...(LIST_ENTRIES.vikunja.share as Record<string, unknown>), levels: { read: 'ro' } };
    const { stack } = listStack([{ ...LIST_ENTRIES.vikunja, share }]);
    expect((await readShareableAddons(stack, stackFiles()))[0]?.levels).toEqual(['read']);
  });

  it('throws when addon.sh list fails', async () => {
    const { stack } = listStack([], 1);
    await expect(readShareableAddons(stack, stackFiles())).rejects.toThrow('addon.sh list exited with code 1');
  });
});

describe('endpointUsable', () => {
  const MANIFEST_PY = 'scripts/lib/addon_manifest.py';

  it('is true for a member-keys add-on on any stack', async () => {
    expect(await endpointUsable(stackFiles(), VIKUNJA)).toBe(true);
  });

  it('is true for a share.auth add-on when the stack has ENDPOINT_SECRETS', async () => {
    const files = stackFiles({ [MANIFEST_PY]: 'ENDPOINT_SECRETS = {"ro": "endpoint_ro", "rw": "endpoint_rw"}\n' });
    expect(await endpointUsable(files, ACTUAL)).toBe(true);
  });

  it('is false for a share.auth add-on on a stack without it', async () => {
    expect(await endpointUsable(stackFiles({ [MANIFEST_PY]: 'def share_block(m):\n  pass\n' }), ACTUAL)).toBe(false);
    expect(await endpointUsable(stackFiles(), ACTUAL)).toBe(false);
  });
});
