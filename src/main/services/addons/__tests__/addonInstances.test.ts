import { describe, expect, it } from 'vitest';
import type { StackCommands } from '../../stackHost/types';
import { addonDoneLine } from './addonShOutput';
import {
  connectEndpointInstance,
  SHARE_WRITE_BIND,
  disconnectInstance,
  listAddonInstances,
  parseAddonInstance,
  readInstanceSecret,
  setInstanceShare,
  setInstanceTrust,
  sharedReadWrite,
  shareForwardRules,
  shareHandsOut,
  type StackScripts,
} from '../addonInstances';

type Call = { script: string; args: string[]; input?: string };

/** A stand-in `runScript` that prints `stdout` and `stderr` and exits with `code`. */
function fakeStack(stdout: string[], code = 0, stderr: string[] = []): { stack: StackScripts; calls: Call[] } {
  const calls: Call[] = [];
  const runScript: StackCommands['runScript'] = async (script, args, options) => {
    calls.push({ script, args, ...(options.input ? { input: options.input } : {}) });
    for (const line of stdout) options.onStdout?.(line);
    for (const line of stderr) options.onStderr?.(line);
    return code;
  };
  return { stack: { runScript, env: { PATH: '/usr/bin' } }, calls };
}

const HOSTED = {
  slug: 'acme',
  on: true,
  access: 'write',
  trust: 'trusted',
  url: 'https://crm.example.com/mcp?mode=meta',
  header: 'Authorization',
  scheme: 'Bearer',
  levels: { ro: true, rw: false },
  endpoint: false,
};

describe('listAddonInstances', () => {
  it('runs addon.sh instances and reads each line', async () => {
    const shared = { ...HOSTED, slug: 'ada-team', url: 'http://127.0.0.1:45123?mode=meta', trust: 'untrusted', endpoint: true };
    const { stack, calls } = fakeStack([JSON.stringify(HOSTED), 'warning: not json', JSON.stringify(shared)]);
    await expect(listAddonInstances(stack, 'twenty')).resolves.toEqual([
      {
        slug: 'acme',
        on: true,
        access: 'write',
        trust: 'trusted',
        url: 'https://crm.example.com/mcp?mode=meta',
        urls: { ro: 'https://crm.example.com/mcp?mode=meta', rw: 'https://crm.example.com/mcp?mode=meta' },
        levels: { ro: true, rw: false },
        endpoint: false,
      },
      {
        slug: 'ada-team',
        on: true,
        access: 'write',
        trust: 'untrusted',
        url: 'http://127.0.0.1:45123?mode=meta',
        urls: { ro: 'http://127.0.0.1:45123?mode=meta', rw: 'http://127.0.0.1:45123?mode=meta' },
        levels: { ro: true, rw: false },
        endpoint: true,
      },
    ]);
    expect(calls).toEqual([{ script: 'scripts/addon.sh', args: ['instances', 'twenty', '--json'] }]);
  });

  it('drops lines that aren’t instances', async () => {
    const { stack } = fakeStack([JSON.stringify({ slug: '' }), JSON.stringify({ slug: 'x', url: 5 }), JSON.stringify({ ...HOSTED, url: null })]);
    const instances = await listAddonInstances(stack, 'twenty');
    expect(instances).toHaveLength(1);
    expect(instances[0]).toMatchObject({ slug: 'acme', url: null });
  });

  it('throws with the exit code and last stderr line when the command fails', async () => {
    const { stack } = fakeStack([], 1, ['addon.sh: unknown add-on nope']);
    await expect(listAddonInstances(stack, 'nope')).rejects.toThrow('addon.sh instances nope exited with code 1: addon.sh: unknown add-on nope');
  });

  it('reads missing fields as off, trusted and without keys', () => {
    expect(parseAddonInstance({ slug: 'x', url: null })).toEqual({
      slug: 'x',
      on: false,
      access: '',
      trust: 'trusted',
      url: null,
      urls: { ro: null, rw: null },
      levels: { ro: false, rw: false },
      endpoint: false,
    });
  });

  // An Actual line as `addon_manifest.instances_view` writes it at the v0.3.20 tag: `url` is the
  // own level's entry in `urls`, each a loopback listener or null.
  const ACTUAL = {
    slug: 'home',
    on: true,
    access: '',
    trust: 'trusted',
    url: 'http://127.0.0.1:5007/home/mcp',
    header: 'Authorization',
    scheme: 'Bearer',
    levels: { ro: true, rw: false },
    endpoint: false,
    urls: { ro: 'http://127.0.0.1:5007/home/mcp', rw: null as string | null },
  };

  it('reads urls per level, null for a level with no listener', () => {
    expect(parseAddonInstance(ACTUAL)).toMatchObject({
      url: 'http://127.0.0.1:5007/home/mcp',
      urls: { ro: 'http://127.0.0.1:5007/home/mcp', rw: null },
    });
    // Host ports off: both null, and so is url.
    expect(parseAddonInstance({ ...ACTUAL, url: null, urls: { ro: null, rw: null } })).toMatchObject({
      url: null,
      urls: { ro: null, rw: null },
    });
    // Served read-write.
    expect(parseAddonInstance({ ...ACTUAL, urls: { ro: 'http://127.0.0.1:5007/home/mcp', rw: 'http://127.0.0.1:5008/home/mcp' } }).urls).toEqual({
      ro: 'http://127.0.0.1:5007/home/mcp',
      rw: 'http://127.0.0.1:5008/home/mcp',
    });
  });

  it('reads a line without urls (Twenty before v0.3.20) as both levels at url', () => {
    expect(parseAddonInstance(HOSTED)?.urls).toEqual({ ro: HOSTED.url, rw: HOSTED.url });
  });

  it('reads a malformed level as null', () => {
    expect(parseAddonInstance({ ...ACTUAL, urls: { ro: 5, rw: '' } })?.urls).toEqual({ ro: null, rw: null });
  });
});

describe('readInstanceSecret', () => {
  const KEY = 'tw-secret-ro-key-123';

  it('returns the key addon.sh secret prints', async () => {
    const { stack, calls } = fakeStack([KEY]);
    await expect(readInstanceSecret(stack, 'twenty', 'acme', 'ro')).resolves.toBe(KEY);
    expect(calls).toEqual([{ script: 'scripts/addon.sh', args: ['secret', 'twenty', '--instance', 'acme', '--level', 'ro'] }]);
  });

  it('is null when the stack has no key for that level (exit 2)', async () => {
    const { stack } = fakeStack([], 2, ['twenty has no instance acme']);
    await expect(readInstanceSecret(stack, 'twenty', 'acme', 'rw')).resolves.toBeNull();
  });

  it('throws with the exit code only, never output, on any other failure', async () => {
    const { stack } = fakeStack([KEY], 1);
    const error = await readInstanceSecret(stack, 'twenty', 'acme', 'ro').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('addon.sh secret twenty exited with code 1');
    expect((error as Error).message).not.toContain(KEY);
  });
});

describe('connectEndpointInstance', () => {
  const credentials = { access: 'read' as const, trust: 'untrusted' as const, ro: 'listener-read-token', rw: 'listener-write-token' };
  const done = addonDoneLine('twenty', 'connect', { mcp: ['crm-ada-family'] });

  it('runs connect --endpoint with the access, trust and both tokens on stdin only', async () => {
    const { stack, calls } = fakeStack([JSON.stringify({ phase: 'setup', step: 'register' }), done]);
    await connectEndpointInstance(stack, 'twenty', 'ada-family', 'http://host.docker.internal:41000', credentials, false);
    expect(calls).toEqual([
      {
        script: 'scripts/addon.sh',
        args: ['connect', 'twenty', '--instance', 'ada-family', '--endpoint', 'http://host.docker.internal:41000', '--json'],
        input: JSON.stringify(credentials),
      },
    ]);
  });

  it('sends a write bind on stdin, the profiles an owner’s own instance gets at rw (ADR 0076 §3)', async () => {
    expect(SHARE_WRITE_BIND).toEqual({ default: 'rw', browser: 'rw', 'api-server': 'ro' });
    const { stack, calls } = fakeStack([addonDoneLine('actual', 'connect', { mcp: ['budget-ada-home'] })]);
    const write = { ...credentials, access: 'write' as const, bind: SHARE_WRITE_BIND };
    await connectEndpointInstance(stack, 'actual', 'ada-home', 'http://host.docker.internal:41000', write, false);
    expect(JSON.parse(calls[0]!.input ?? '')).toEqual({ ...credentials, access: 'write', bind: { default: 'rw', browser: 'rw', 'api-server': 'ro' } });
  });

  it('passes --force to replace an instance', async () => {
    const { stack, calls } = fakeStack([addonDoneLine('twenty', 'connect', { mcp: ['crm-ada-family'], replaced: true })]);
    await connectEndpointInstance(stack, 'twenty', 'ada-family', 'http://host.docker.internal:41001', credentials, true);
    expect(calls[0]!.args).toEqual(['connect', 'twenty', '--instance', 'ada-family', '--endpoint', 'http://host.docker.internal:41001', '--force', '--json']);
  });

  it('throws the stack’s error, with any token in it redacted', async () => {
    const { stack } = fakeStack(
      [JSON.stringify({ phase: 'error', error: 'exists', message: 'twenty already has an instance ada-family listener-read-token' })],
      2
    );
    const error = (await connectEndpointInstance(stack, 'twenty', 'ada-family', 'http://x:1', credentials, false).catch((e: unknown) => e)) as Error;
    expect(error.message).toContain('addon.sh connect twenty --instance ada-family: exists: twenty already has an instance ada-family');
    expect(error.message).not.toContain('listener-read-token');
  });
});

describe('disconnectInstance', () => {
  it('runs disconnect and counts a slug the stack doesn’t have as removed', async () => {
    const { stack, calls } = fakeStack([addonDoneLine('twenty', 'disconnect')]);
    await disconnectInstance(stack, 'twenty', 'ada-family');
    expect(calls[0]!.args).toEqual(['disconnect', 'twenty', '--instance', 'ada-family', '--json']);
    const missing = fakeStack([JSON.stringify({ phase: 'error', error: 'not_found', message: 'twenty has no instance ada-family' })], 2);
    await expect(disconnectInstance(missing.stack, 'twenty', 'ada-family')).resolves.toBeUndefined();
  });

  it('throws on any other failure', async () => {
    const { stack } = fakeStack([JSON.stringify({ phase: 'error', error: 'busy', message: 'another add-on command is running' })], 1);
    await expect(disconnectInstance(stack, 'twenty', 'ada-family')).rejects.toThrow('busy: another add-on command is running');
  });
});

describe('setInstanceTrust', () => {
  it('runs configure --instance with only the trust on stdin', async () => {
    const { stack, calls } = fakeStack(['{"flags": {}}']);
    await setInstanceTrust(stack, 'twenty', 'ada-family', 'trusted');
    expect(calls).toEqual([{ script: 'scripts/addon.sh', args: ['configure', 'twenty', '--instance', 'ada-family'], input: '{"trust":"trusted"}' }]);
  });

  it('throws with the exit code and the last stderr line', async () => {
    const { stack } = fakeStack([], 2, ['error: slug: slug must be lowercase letters, digits and -']);
    await expect(setInstanceTrust(stack, 'twenty', 'Bad', 'untrusted')).rejects.toThrow(
      'addon.sh configure twenty --instance Bad exited with code 2: error: slug: slug must be lowercase letters, digits and -'
    );
  });
});

describe('shareHandsOut', () => {
  const listing = (share: unknown) =>
    JSON.stringify([{ shortId: 'actual' }, { shortId: 'twenty', ...(share === undefined ? {} : { share }) }], null, 2).split('\n');

  it('reads share.handout from addon.sh list --json', async () => {
    const { stack, calls } = fakeStack(listing({ levels: { read: 'ro' }, handout: true }));
    await expect(shareHandsOut(stack, 'twenty')).resolves.toBe(true);
    expect(calls).toEqual([{ script: 'scripts/addon.sh', args: ['list', '--json'] }]);
  });

  it('is false without a share block, without handout, or for an add-on not listed', async () => {
    await expect(shareHandsOut(fakeStack(listing(undefined)).stack, 'twenty')).resolves.toBe(false);
    await expect(shareHandsOut(fakeStack(listing({ levels: { read: 'ro' } })).stack, 'twenty')).resolves.toBe(false);
    await expect(shareHandsOut(fakeStack(listing({ handout: true })).stack, 'vikunja')).resolves.toBe(false);
  });

  it('throws with the exit code when the listing fails', async () => {
    await expect(shareHandsOut(fakeStack([], 1).stack, 'twenty')).rejects.toThrow('addon.sh list exited with code 1');
  });
});

describe('shareForwardRules', () => {
  // Twenty's `share` block as stack v0.3.20's `addon.sh list --json` prints it.
  const forward = { methods: ['POST'], path: '', query: ['mode'], headers: { request: [] as string[], response: [] as string[] } };
  const listing = (share: unknown) =>
    JSON.stringify([{ shortId: 'actual' }, { shortId: 'twenty', ...(share === undefined ? {} : { share }) }], null, 2).split('\n');

  it('reads share.forward from addon.sh list --json as the stack wrote it', async () => {
    const { stack, calls } = fakeStack(listing({ levels: { read: 'ro' }, forward, handout: true }));
    await expect(shareForwardRules(stack, 'twenty')).resolves.toEqual(forward);
    expect(calls).toEqual([{ script: 'scripts/addon.sh', args: ['list', '--json'] }]);
  });

  it('is null without a share block or a forward, or for an add-on not listed', async () => {
    await expect(shareForwardRules(fakeStack(listing(undefined)).stack, 'twenty')).resolves.toBeNull();
    await expect(shareForwardRules(fakeStack(listing({ levels: { read: 'ro' } })).stack, 'twenty')).resolves.toBeNull();
    await expect(shareForwardRules(fakeStack(listing({ forward })).stack, 'vikunja')).resolves.toBeNull();
  });

  it('throws with the exit code when the listing fails', async () => {
    await expect(shareForwardRules(fakeStack([], 1).stack, 'twenty')).rejects.toThrow('addon.sh list exited with code 1');
  });
});

describe('setInstanceShare', () => {
  it('runs configure --instance with only the share on stdin, "rw" or null', async () => {
    const { stack, calls } = fakeStack(['{"flags": {}}']);
    await setInstanceShare(stack, 'actual', 'home', 'rw');
    await setInstanceShare(stack, 'actual', 'home', null);
    expect(calls).toEqual([
      { script: 'scripts/addon.sh', args: ['configure', 'actual', '--instance', 'home'], input: '{"share":"rw"}' },
      { script: 'scripts/addon.sh', args: ['configure', 'actual', '--instance', 'home'], input: '{"share":null}' },
    ]);
  });

  it('throws with the exit code and the last stderr line', async () => {
    const { stack } = fakeStack([], 2, ['error: share: this add-on cannot serve an instance read-write for sharing']);
    await expect(setInstanceShare(stack, 'twenty', 'acme', 'rw')).rejects.toThrow(
      'addon.sh configure twenty --instance acme exited with code 2: error: share: this add-on cannot serve an instance read-write for sharing'
    );
  });
});

describe('sharedReadWrite', () => {
  // Actual's instances as stack v0.3.20's `addon.sh list --json` prints them: `share` only when set.
  const listing = (instances: unknown) => JSON.stringify([{ shortId: 'twenty', instances: { x: { share: 'rw' } } }, { shortId: 'actual', instances }]).split('\n');

  it('lists the instances whose share is "rw"', async () => {
    const { stack, calls } = fakeStack(listing({ home: { share: 'rw' }, work: { bind: { default: 'rw' } }, odd: { share: 'ro' } }));
    await expect(sharedReadWrite(stack, 'actual')).resolves.toEqual(['home']);
    expect(calls).toEqual([{ script: 'scripts/addon.sh', args: ['list', '--json'] }]);
  });

  it('is empty for an add-on with no instances or not listed, and throws when the listing fails', async () => {
    await expect(sharedReadWrite(fakeStack(listing(undefined)).stack, 'actual')).resolves.toEqual([]);
    await expect(sharedReadWrite(fakeStack(listing({})).stack, 'vikunja')).resolves.toEqual([]);
    await expect(sharedReadWrite(fakeStack([], 1).stack, 'actual')).rejects.toThrow('addon.sh list exited with code 1');
  });
});
