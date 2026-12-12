/**
 * Stack contract: a Twenty workspace used from a Circle (ADR 0048 §5, CR 0044 R3, R4). Boundary
 * registers it with `addon.sh connect --endpoint`, whose register step is
 * `addon_cli.py connect-endpoint`. This runs that step against a temp data root with stdin as
 * Boundary sends it, then the stack's registration plan (`addon_manifest.py instances-plan`, what
 * the Hermes bootstraps read), and checks that Hermes would register `crm-<slug>` at the listener
 * with the token for the access chosen and the trust given, with Twenty's flag off. Then it calls
 * the listener the way that entry would. Needs the stack's checkout and `python3`, not a running
 * stack.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkAgentRequest, readLimitedBody } from '../../hostBridge/requestGuard';
import { startServiceListener, type ServiceListener } from '../../../../../packages/circles/src/main/serviceListener';
import { listenerUrl } from '../../../../../packages/circles/src/main/usedServices';
import { defaultStackRoot } from './stackHarness';

const root = process.env.BOUNDARY_ASSISTANT_ROOT?.trim() || defaultStackRoot();
const lib = root ? path.join(root, 'scripts', 'lib') : '';
const planner = path.join(lib, 'addon_manifest.py');
const cli = path.join(lib, 'addon_cli.py');
const ready =
  !!root && fs.existsSync(planner) && fs.existsSync(cli) && fs.existsSync(path.join(root, 'addons', 'twenty', 'addon.json'));

const READ = 'read-token-for-the-stack-test';
const WRITE = 'write-token-for-the-stack-test';

/** Python with only PATH, so no TWENTY_* flag from this shell reaches the plan. */
const pyEnv = { PATH: process.env.PATH };

/** `addon_cli.py <args>` against the temp data root, with `input` on stdin. */
function addonCli(dataRoot: string, args: string[], input: Record<string, unknown>): string {
  return execFileSync('python3', [cli, '--addons-dir', path.join(root!, 'addons'), '--data-root', dataRoot, ...args], {
    env: pyEnv,
    input: JSON.stringify(input),
    encoding: 'utf8',
  });
}

/** `name|title|on|url|keyenv|keyfile|timeout|connect|pins|reason|header|scheme|tools|headers|trust` by name. */
function plan(dataRoot: string, profile: string): Map<string, string[]> {
  const out = execFileSync('python3', [planner, 'instances-plan', path.join(root!, 'addons'), path.join(dataRoot, 'addons'), profile], {
    env: pyEnv,
    encoding: 'utf8',
  });
  return new Map(out.trim().split('\n').map((line) => [line.split('|')[0]!, line.split('|')] as const));
}

describe.skipIf(!ready)(
  `a workspace used from a Circle${ready ? '' : ' (skipped: no addon_cli.py, addon_manifest.py or Twenty manifest in the stack folder)'}`,
  () => {
    let tmp: string;
    let listener: ServiceListener;
    const calls: Array<{ level: string; path: string }> = [];

    beforeAll(async () => {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-service-stack-test-'));
      listener = await startServiceListener({
        guard: { check: checkAgentRequest, readBody: readLimitedBody },
        port: 0,
        tokens: { read: READ, write: WRITE },
        service: 'twenty.main',
        describe: () => ({ provider: 'Ada', service: 'Twenty' }),
        call: async (request) => {
          calls.push({ level: request.level, path: request.path });
          return Response.json({ jsonrpc: '2.0', id: 1, result: {} });
        },
      });
      // Both tokens always go, as usedServices sends them.
      const endpoint = listenerUrl(listener.port);
      addonCli(tmp, ['connect-endpoint', 'twenty', 'ada-family', '--endpoint', endpoint], {
        access: 'read',
        trust: 'untrusted',
        ro: READ,
        rw: WRITE,
      });
      addonCli(tmp, ['connect-endpoint', 'twenty', 'bo-family', '--endpoint', endpoint], {
        access: 'write',
        trust: 'trusted',
        ro: READ,
        rw: WRITE,
      });
    });

    afterAll(async () => {
      await listener?.close();
      if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('registers a read workspace at the listener’s root, untrusted, with the read key and Twenty’s flag off', () => {
      const entry = plan(tmp, 'default').get('crm-ada-family');
      expect(entry, 'crm-ada-family in the plan').toBeDefined();
      const [, , on, url, , keyfile, , , , reason, header, scheme, , , trust] = entry!;
      expect({ on, reason }).toEqual({ on: '1', reason: '' });
      expect(url).toBe(`http://host.docker.internal:${listener.port}?mode=meta`);
      expect(keyfile).toMatch(/ada-family\.key_ro$/);
      expect({ header, scheme, trust }).toEqual({ header: 'Authorization', scheme: 'Bearer', trust: 'untrusted' });
    });

    it('keeps the write token only for write access', () => {
      const secrets = fs.readdirSync(path.join(tmp, 'addons', 'twenty', 'secrets')).sort();
      expect(secrets).toEqual(['ada-family.key_ro', 'bo-family.key_ro', 'bo-family.key_rw']);
      const entry = plan(tmp, 'default').get('crm-bo-family')!;
      expect(entry[5]).toMatch(/bo-family\.key_rw$/);
      expect(entry[14]).toBe('');
    });

    it('serves no shared instance to the unattended api-server profile', () => {
      expect(plan(tmp, 'api-server').get('crm-ada-family')![2]).toBe('0');
    });

    it('changes the trust with configure --instance and keeps the rest', () => {
      addonCli(tmp, ['configure', 'twenty', '--instance', 'ada-family'], { trust: 'trusted' });
      const entry = plan(tmp, 'default').get('crm-ada-family')!;
      expect(entry[14]).toBe('');
      expect(entry[3]).toBe(`http://host.docker.internal:${listener.port}?mode=meta`);
      addonCli(tmp, ['configure', 'twenty', '--instance', 'ada-family'], { trust: 'untrusted' });
      expect(plan(tmp, 'default').get('crm-ada-family')![14]).toBe('untrusted');
    });

    it('answers that entry’s URL and key at the level the key unlocks, and sends it on as /mcp', async () => {
      const [, , , url, , keyfile] = plan(tmp, 'default').get('crm-ada-family')!;
      const key = fs.readFileSync(path.isAbsolute(keyfile!) ? keyfile! : path.join(tmp, 'addons', keyfile!), 'utf8');
      const response = await fetch(url!.replace('host.docker.internal', '127.0.0.1'), {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      });
      expect(response.status).toBe(200);
      expect(calls.at(-1)).toEqual({ level: 'read', path: '/mcp?mode=meta' });
    });
  }
);
