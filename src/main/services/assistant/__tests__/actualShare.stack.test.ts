/**
 * Stack contract: Actual's token-checked loopback listeners for sharing a budget (CR 0026 round
 * 8, CR 0044 round 2, stack v0.3.20). Turns host ports on with `setHostPorts` (the real `addon.sh
 * configure actual` with `host_ports`, then `enable actual`), reads the first connected budget's
 * `urls.ro` from `addon.sh instances actual --json` and its server token from `addon.sh secret
 * actual --level ro`, then checks the read-only listener: `initialize` on `POST /<slug>/mcp`
 * answers 401 without the token and 200 with it, `Mcp-Session-Id` comes back, `DELETE` ends the
 * session, and the ended session gets 404. Then it turns host ports off, checks the listener is
 * gone, and turns them back on if they were on before.
 *
 * A second case runs the provider's side of sharing a budget (actual sharing plan, phase C)
 * through `createActualSharing`: readying a budget for a write share turns the listeners on and,
 * for a budget no profile binds `rw`, sets `share: "rw"`, after which `urls.rw` is set and the
 * read-write listener answers `initialize` with the `rw` token; the follow-up after the last grant
 * ends clears `share` and turns the listeners off.
 *
 * It edits the stack's `.env` through `addon.sh`, so it runs only with
 * BOUNDARY_STACK_CHECK_ACTUAL_SHARE=1, against a stack with Actual enabled and at least one
 * connected budget. `addon.sh enable` runs compose, so it runs with the project and compose files
 * of the running Hermes container (stackScriptEnv) and skips against a Boundary-managed stack,
 * whose compose environment only the app can build. The token never reaches a log line or an
 * assertion message.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isAddonScriptFailure } from '../../../../shared/types/addons';
import { actualAvailable, createActualService, readActualFlags, type ActualService } from '../../addons/actualAddon';
import {
  listAddonInstances,
  readInstanceSecret,
  setInstanceShare,
  sharedReadWrite,
  type AddonInstance,
  type StackScripts,
} from '../../addons/addonInstances';
import { createListenerSharing } from '../../circleSharing/listenerSharing';
import { runAddonScript, runAddonScriptPlain } from '../../addons/addonScript';
import { localStackFiles } from '../../stackHost/localStackHost';
import { localRunScript } from '../../stackHost/localScript';
import { resolveAssistantUserContentRoot } from '../assistantPaths';
import { probeStack, skipNote, stackScriptEnv } from './stackHarness';

const probe = await probeStack();
const root = probe.ok ? probe.target.root : '';
const dataRoot = root ? resolveAssistantUserContentRoot(root) : '';
const files = localStackFiles({ stackRoot: root, userContentRoot: () => dataRoot });
const scriptEnv = probe.ok ? stackScriptEnv(probe.target) : null;
const stack: StackScripts = { runScript: localRunScript(root), env: scriptEnv?.ok ? scriptEnv.env : {} };
const optIn = process.env.BOUNDARY_STACK_CHECK_ACTUAL_SHARE === '1';
const enabled = probe.ok && (await actualAvailable(files)) && (await readActualFlags(files)).enabled;
const budgets: AddonInstance[] =
  optIn && enabled && scriptEnv?.ok ? (await listAddonInstances(stack, 'actual')).filter((i) => !i.endpoint) : [];
const why = !optIn
  ? ' (skipped: set BOUNDARY_STACK_CHECK_ACTUAL_SHARE=1; it changes host_ports in the stack’s .env)'
  : scriptEnv?.ok === false
    ? ` (skipped: ${scriptEnv.reason})`
    : !enabled
      ? ' (skipped: Actual isn’t enabled in the stack under test)'
      : budgets.length === 0
        ? ' (skipped: no budget is connected; connect one in Actual’s page first)'
        : '';
const runs = optIn && enabled && scriptEnv?.ok === true && budgets.length > 0;

const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'boundary-test-stack', version: '0' } },
};

/** A request to the listener; resolves with the status and the session id, body discarded. */
async function call(
  url: string,
  init: { method: 'POST' | 'DELETE'; token?: string; session?: string; body?: unknown }
): Promise<{ status: number; session: string | null }> {
  const headers: Record<string, string> = { accept: 'application/json, text/event-stream' };
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  if (init.session) headers['mcp-session-id'] = init.session;
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(url, {
    method: init.method,
    headers,
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    signal: AbortSignal.timeout(60_000),
  });
  await response.body?.cancel();
  return { status: response.status, session: response.headers.get('mcp-session-id') };
}

/** Whether anything answers HTTP at `url`'s origin; false on a refused connection. */
async function answers(url: string): Promise<boolean> {
  try {
    const response = await fetch(new URL('/', url), { signal: AbortSignal.timeout(5_000) });
    await response.body?.cancel();
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!probe.ok)(`Actual's share listeners${skipNote(probe)}${why}`, () => {
  let service: ActualService;
  let wasOn = false;
  let sharedBefore: string[] = [];
  const slug = budgets[0]?.slug ?? '';

  beforeAll(async () => {
    service = createActualService({
      paths: () => ({ root, dataRoot }),
      files,
      run: (script, args, options = {}) => runAddonScript({ ...stack, script, args, ...options }),
      runPlain: (script, args, options = {}) => runAddonScriptPlain({ ...stack, script, args, ...options }),
      exclusive: (work) => work(),
      log: () => undefined,
    });
    if (runs) {
      wasOn = (await readActualFlags(files)).hostPorts;
      sharedBefore = await sharedReadWrite(stack, 'actual');
    }
  });

  afterAll(async () => {
    // Leave share and host_ports as they were, even after a failed case.
    if (runs && !sharedBefore.includes(slug) && (await sharedReadWrite(stack, 'actual')).includes(slug)) {
      await setInstanceShare(stack, 'actual', slug, null);
    }
    if (runs && (await readActualFlags(files)).hostPorts !== wasOn) await service.setHostPorts(wasOn);
  }, 600_000);

  it.skipIf(!runs)(
    'answers initialize on the ro listener only with the token, and DELETE ends the session',
    async () => {
      const on = await service.setHostPorts(true);
      if (isAddonScriptFailure(on)) throw new Error(`setHostPorts(true): ${on.error}: ${on.message}`);
      expect(on.hostPorts?.ro.port).toEqual(expect.any(Number));
      expect(on.hostPorts?.rw.port).toEqual(expect.any(Number));
      expect((await readActualFlags(files)).hostPorts).toBe(true);

      const budget = (await listAddonInstances(stack, 'actual')).find((i) => i.slug === slug);
      expect(budget?.urls.ro).toBe(`http://127.0.0.1:${on.hostPorts?.ro.port}/${slug}/mcp`);
      const url = budget!.urls.ro!;
      const token = await readInstanceSecret(stack, 'actual', slug, 'ro');
      expect(token, 'addon.sh secret actual --level ro printed no token').toBeTruthy();

      expect((await call(url, { method: 'POST', body: INITIALIZE })).status).toBe(401);
      expect((await call(url, { method: 'POST', token: 'not-the-token', body: INITIALIZE })).status).toBe(401);

      const opened = await call(url, { method: 'POST', token: token!, body: INITIALIZE });
      expect(opened.status).toBe(200);
      expect(opened.session, 'no Mcp-Session-Id on the initialize answer').toBeTruthy();

      const ended = await call(url, { method: 'DELETE', token: token!, session: opened.session! });
      expect(ended.status).toBeGreaterThanOrEqual(200);
      expect(ended.status).toBeLessThan(300);
      const after = await call(url, {
        method: 'POST',
        token: token!,
        session: opened.session!,
        body: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      });
      expect(after.status).toBe(404);

      const off = await service.setHostPorts(false);
      if (isAddonScriptFailure(off)) throw new Error(`setHostPorts(false): ${off.error}: ${off.message}`);
      expect(off.hostPorts).toBeNull();
      expect((await readActualFlags(files)).hostPorts).toBe(false);
      expect((await listAddonInstances(stack, 'actual')).find((i) => i.slug === slug)?.urls).toEqual({ ro: null, rw: null });
      expect(await answers(url), 'the ro listener still answers after enable with host_ports off').toBe(false);
    },
    900_000
  );

  it.skipIf(!runs)(
    'readies a budget for a write share and stops serving it once the last grant ends',
    async () => {
      const sharing = createListenerSharing({
        addon: 'actual',
        setting: 'host_ports',
        title: 'Actual',
        noun: 'budget',
        stack: async () => stack,
        portUrl: (port) => `http://127.0.0.1:${port}`,
        addonOn: async () => (await readActualFlags(files)).enabled,
        listenersOn: async () => (await readActualFlags(files)).hostPorts,
        setListeners: (on) => service.setHostPorts(on),
        exclusive: (work) => work(),
        log: () => undefined,
      });
      if ((await readActualFlags(files)).hostPorts) await service.setHostPorts(false);
      const boundRw = (await listAddonInstances(stack, 'actual')).find((i) => i.slug === slug)?.access === 'write';

      await sharing.prepare(slug, ['read', 'write']);
      expect((await readActualFlags(files)).hostPorts).toBe(true);
      const budget = (await listAddonInstances(stack, 'actual')).find((i) => i.slug === slug);
      expect(budget?.urls.rw, 'urls.rw stayed null after readying for write').toBeTruthy();
      if (!boundRw) expect(await sharedReadWrite(stack, 'actual')).toContain(slug);

      const keys = await sharing.keys(slug);
      expect(keys?.write, 'no rw token for a budget served read-write').toBeTruthy();
      const upstream = await sharing.upstream(slug);
      expect(upstream?.writeMcpUrl).toBe(budget!.urls.rw);
      expect(upstream?.forward?.headers.request).toContain('mcp-session-id');
      const opened = await call(budget!.urls.rw!, { method: 'POST', token: keys!.write!, body: INITIALIZE });
      expect(opened.status).toBe(200);
      if (opened.session) await call(budget!.urls.rw!, { method: 'DELETE', token: keys!.write!, session: opened.session });

      await sharing.afterChange([]);
      expect(await sharedReadWrite(stack, 'actual')).toEqual(sharedBefore);
      expect((await readActualFlags(files)).hostPorts).toBe(false);
    },
    900_000
  );
});
