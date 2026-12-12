/**
 * Stack contract: what a provider's shared service gateway reads from the stack (CR 0044 R1–R2,
 * CR 0025 R1, stack v0.3.19). Runs the real `addon.sh list`, `instances` and `secret` against the
 * running stack, and, while this Mac's Twenty is on, mints a read key with `crm.sh key create`,
 * uses it at Twenty's MCP endpoint, then revokes it and checks it is refused.
 *
 * The key case changes the stack's Twenty: it leaves one revoked key named
 * `Boundary test:stack <time>`.
 *
 * Member keys in a hosted workspace (`crm.sh key --slug`, CR 0025 R3) run only when the stack
 * already has that workspace and the owner's sign-in is given in `BOUNDARY_TEST_HOSTED_SLUG`,
 * `BOUNDARY_TEST_HOSTED_OWNER_EMAIL` and `BOUNDARY_TEST_HOSTED_OWNER_PASSWORD`. That case also
 * leaves one revoked key in the workspace. A second workspace on this Mac's Twenty (a
 * multi-workspace stack) takes the same `--slug` path, since only `main` uses the `.env` login.
 * It runs once with the login in the environment and, on a tree that has `--owner-stdin`
 * (CR 0025 R4, stack v0.3.20), once with it on stdin.
 *
 * From stack v0.3.21 every `crm.sh key` action takes `--json` (the host script protocol), and the
 * share block's `memberKeys` argvs end in it; on such a tree the key calls pass `jsonLines`, as
 * circleSharing.ts does.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { listAddonInstances, readInstanceSecret, type AddonInstance, type StackScripts } from '../../addons/addonInstances';
import { findListEntry, runAddonScriptPlain } from '../../addons/addonScript';
import { checkOwnerLogin, createMemberKey, CrmKeyError, keyJsonLinesAvailable, listMemberKeys, ownerStdinAvailable, revokeMemberKey } from '../../addons/crmKeys';
import { instanceUpstream } from '../../circleSharing/circleSharing';
import { stackFilesAt } from '../../stackHost/activeStack';
import { localRunScript } from '../../stackHost/localScript';
import { probeStack, skipNote } from './stackHarness';

const probe = await probeStack();
const root = probe.ok ? probe.target.root : '';
const stack: StackScripts = { runScript: localRunScript(root), env: process.env };

async function twentyListEntry(): Promise<Record<string, unknown>> {
  const outcome = await runAddonScriptPlain({ ...stack, script: 'addon.sh', args: ['list', '--json'], timeoutMs: 60_000 });
  if (outcome.code !== 0) throw new Error(`addon.sh list exited with code ${outcome.code}`);
  const entry = findListEntry(outcome.stdout, 'twenty');
  if (!entry) throw new Error('addon.sh list has no twenty entry');
  return entry;
}

/** One JSON-RPC call to Twenty's MCP endpoint with `token`; resolves with the HTTP status. */
async function mcpStatus(mcpUrl: string, token: string): Promise<number> {
  const response = await fetch(`${mcpUrl}?mode=meta`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    signal: AbortSignal.timeout(20_000),
  });
  await response.body?.cancel();
  return response.status;
}

describe.skipIf(!probe.ok)(`the stack's sharing commands${skipNote(probe)}`, () => {
  let instances: AddonInstance[] = [];
  let jsonLines = false;

  beforeAll(async () => {
    instances = await listAddonInstances(stack, 'twenty');
    jsonLines = await keyJsonLinesAvailable(stackFilesAt(root));
  }, 120_000);

  it('lists Twenty’s share block with both levels, POST with mode kept, member key commands and handout', async () => {
    const share = (await twentyListEntry()).share;
    const argv = (action: string) => ['scripts/crm.sh', 'key', action, ...(jsonLines ? ['--json'] : [])];
    expect(share).toMatchObject({
      levels: { read: 'ro', write: 'rw' },
      forward: { methods: ['POST'], query: ['mode'] },
      memberKeys: { create: argv('create'), revoke: argv('revoke'), list: argv('list') },
      handout: true,
    });
  }, 120_000);

  it('reports instances with a URL a client reaches and never a key', async () => {
    const raw = await runAddonScriptPlain({ ...stack, script: 'addon.sh', args: ['instances', 'twenty', '--json'], timeoutMs: 60_000 });
    expect(raw.code).toBe(0);
    for (const instance of instances) {
      if (instance.url) expect(instance.url).toMatch(/^https?:\/\//);
      if (!instance.endpoint) expect(instance.url ?? '').not.toContain('host.docker.internal');
      for (const level of ['ro', 'rw'] as const) {
        if (!instance.levels[level]) continue;
        const key = await readInstanceSecret(stack, 'twenty', instance.slug, level);
        expect(key).toBeTruthy();
        expect(raw.stdout).not.toContain(key!);
      }
    }
    const main = instances.find((instance) => instance.slug === 'main');
    if (main?.url) expect(new URL(main.url).hostname).toBe('127.0.0.1');
  }, 120_000);

  it('gives no key for an unknown instance', async () => {
    await expect(readInstanceSecret(stack, 'twenty', 'no-such-workspace-test', 'ro')).resolves.toBeNull();
  }, 60_000);

  it('mints a member key on this Mac’s Twenty that works until it is revoked', async (context) => {
    const main = instances.find((instance) => instance.slug === 'main');
    const upstream = instanceUpstream(main ?? null, (port) => `http://127.0.0.1:${port}`);
    if (!upstream) return context.skip();
    const name = `Boundary test:stack ${new Date().toISOString()}`;
    let key;
    try {
      key = await createMemberKey(stack, { name, access: 'read', jsonLines });
    } catch (error) {
      if (error instanceof CrmKeyError && error.reason === 'local_off') return context.skip();
      throw error;
    }
    try {
      expect(await mcpStatus(upstream.mcpUrl, key.token)).toBe(200);
      expect(await listMemberKeys(stack, { name, jsonLines })).toEqual([{ id: key.id, name }]);
    } finally {
      await revokeMemberKey(stack, { id: key.id, jsonLines });
    }
    expect(await listMemberKeys(stack, { name, jsonLines })).toEqual([]);
    expect(await mcpStatus(upstream.mcpUrl, key.token)).not.toBe(200);
    // A second revoke succeeds, so a retried revoke is safe.
    await expect(revokeMemberKey(stack, { id: key.id, jsonLines })).resolves.toBeUndefined();
  }, 300_000);

  it('refuses a hosted workspace’s key command without the owner’s sign-in', async (context) => {
    const hosted = instances.find((instance) => instance.slug !== 'main' && !instance.endpoint);
    if (!hosted) return context.skip();
    await expect(listMemberKeys(stack, { slug: hosted.slug, name: 'Boundary test:stack', jsonLines })).rejects.toMatchObject({ reason: 'usage' });
  }, 120_000);

  for (const ownerStdin of [false, true]) {
    it(`mints a member key in a hosted workspace with the owner’s sign-in on ${ownerStdin ? 'stdin' : 'the environment'}`, async (context) => {
      const slug = process.env.BOUNDARY_TEST_HOSTED_SLUG;
      const email = process.env.BOUNDARY_TEST_HOSTED_OWNER_EMAIL;
      const password = process.env.BOUNDARY_TEST_HOSTED_OWNER_PASSWORD;
      const hosted = instances.find((instance) => instance.slug === slug && !instance.endpoint);
      if (!slug || !email || !password || !hosted) return context.skip();
      if (ownerStdin && !(await ownerStdinAvailable(stackFilesAt(root)))) return context.skip();
      const owner = { email, password };
      const target = { slug, owner, ownerStdin, jsonLines };
      // The app's environment never carries a login to the stack (crmKeys strips it); only `owner` does.
      const scripts: StackScripts = { ...stack, env: { ...process.env, BOUNDARY_TEST_HOSTED_OWNER_PASSWORD: '' } };
      await checkOwnerLogin(scripts, target);
      await expect(checkOwnerLogin(scripts, { slug, ownerStdin, owner: { email, password: `${password}-wrong` } })).rejects.toMatchObject({
        reason: 'login_refused',
      });

      const upstream = instanceUpstream(hosted, (port) => `http://127.0.0.1:${port}`);
      const name = `Boundary test:stack ${new Date().toISOString()}`;
      const key = await createMemberKey(scripts, { ...target, name, access: 'read' });
      try {
        if (upstream) expect(await mcpStatus(upstream.mcpUrl, key.token)).toBe(200);
        expect(await listMemberKeys(scripts, { ...target, name })).toEqual([{ id: key.id, name }]);
      } finally {
        await revokeMemberKey(scripts, { ...target, id: key.id });
      }
      expect(await listMemberKeys(scripts, { ...target, name })).toEqual([]);
      if (upstream) expect(await mcpStatus(upstream.mcpUrl, key.token)).not.toBe(200);
    }, 300_000);
  }
});
