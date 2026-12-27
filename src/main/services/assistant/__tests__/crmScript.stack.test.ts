/**
 * Stack contract: `scripts/crm.sh add`, `remove` and `login-link`'s remote refusal (ADR 0031 §1). Runs the real script against
 * a throwaway HTTP server on 127.0.0.1 standing in for a hosted Twenty. `ENV_FILE` and
 * `CRM_WORKSPACES_DIR` point at a temp folder, so nothing in the stack tree changes. From stack
 * v0.3.18 `add` and `remove` run `addon.sh`, which reloads Hermes with `docker compose run` and
 * `vault.sh reload-plugins`; `docker` here is a stub that records its calls, so the test never
 * reaches a real compose project. Needs only the stack's checkout, `bash`, `curl` and `python3`.
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { connectTwentyWorkspace, disconnectTwentyWorkspace } from '../../addons/crmScript';
import { rekeyLocalTwenty } from '../../addons/twentyCrmInit';
import type { TwentyWorkspace } from '../../../../shared/types/addons';
import { defaultStackRoot } from './stackHarness';
import { localRunScript } from '../../stackHost/localScript';

const root = process.env.BOUNDARY_ASSISTANT_ROOT?.trim() || defaultStackRoot();
const hasScript = !!root && fs.existsSync(path.join(root, 'scripts', 'crm.sh'));

const GOOD_KEY = 'good-key-for-the-stack-test';
const BAD_KEY = 'bad-key-for-the-stack-test';
/** Accepted, but `?mode=meta` lists record tools instead of the catalog tools. */
const NO_CATALOG_KEY = 'no-catalog-key-for-the-stack-test';

/** The tools `crm.sh` requires at `?mode=meta` from stack v0.3.14 (CR 0029 R1). */
const CATALOG_TOOLS = ['get_tool_catalog', 'learn_tools', 'execute_tool'];

/** Records each call and prints nothing, so `compose ps` finds no running hermes. */
const STUB_DOCKER = `#!/bin/bash
echo "docker $* | project=\${COMPOSE_PROJECT_NAME:-}" >> "$STUB_LOG"
exit 0
`;
const STUB_PROJECT = 'boundary-crm-stack-test';

/**
 * A hosted Twenty as `crm.sh` checks it: POST `/mcp?mode=meta` answers `initialize` with 200 for
 * a known key and 401 otherwise, and `tools/list` with the catalog tools (or, for
 * NO_CATALOG_KEY, a record tool only).
 */
function answerTwenty(req: http.IncomingMessage, body: string, res: http.ServerResponse): void {
  const bearer = req.headers.authorization?.replace(/^Bearer /, '');
  if (req.method !== 'POST' || new URL(req.url ?? '/', 'http://x').pathname !== '/mcp') {
    res.statusCode = 404;
    res.end('{}');
    return;
  }
  if (bearer !== GOOD_KEY && bearer !== NO_CATALOG_KEY) {
    res.statusCode = 401;
    res.end('{}');
    return;
  }
  const request = JSON.parse(body || '{}') as { id?: number; method?: string };
  const names = bearer === GOOD_KEY ? CATALOG_TOOLS : ['find_people'];
  const result = request.method === 'tools/list' ? { tools: names.map((name) => ({ name })) } : {};
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id ?? null, result }));
}

describe.skipIf(!hasScript)(
  `crm.sh add and remove${hasScript ? '' : ' (skipped: no scripts/crm.sh in the stack folder)'}`,
  () => {
    let server: http.Server;
    let baseUrl: string;
    let tmp: string;
    let env: NodeJS.ProcessEnv;
    let dockerLog: string;

    beforeAll(async () => {
      server = http.createServer((req, res) => {
        let body = '';
        req.setEncoding('utf8');
        req.on('data', (chunk: string) => (body += chunk));
        req.on('end', () => answerTwenty(req, body, res));
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-stack-test-'));
      fs.writeFileSync(path.join(tmp, '.env'), '');
      fs.mkdirSync(path.join(tmp, 'bin'));
      fs.writeFileSync(path.join(tmp, 'bin', 'docker'), STUB_DOCKER, { mode: 0o755 });
      dockerLog = path.join(tmp, 'docker.log');
      env = {
        PATH: `${path.join(tmp, 'bin')}:${process.env.PATH ?? ''}`,
        STUB_LOG: dockerLog,
        COMPOSE_PROJECT_NAME: STUB_PROJECT,
        HOME: tmp,
        ENV_FILE: path.join(tmp, '.env'),
        CRM_WORKSPACES_DIR: path.join(tmp, 'workspaces'),
        // From stack v0.3.13 crm.sh writes the add-on store under the data root; without this
        // it would write into the stack's own data/addons/twenty.
        ASSISTANT_DATA_ROOT: tmp,
        // As Boundary runs it (buildSovereignSetupEnv): the store helpers on the host's python3.
        STACK_PYTHON: 'host',
      };
    });

    afterAll(async () => {
      await new Promise((resolve) => server?.close(resolve));
      if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    });

    // The Update Twenty action (twenty-crm-init, stack v0.3.18): the script takes
    // init --slug S --rotate --json and, with the local instance off, prints the done line
    // Boundary reads as twenty-off. Only this path runs here: with Twenty on, init would rotate
    // the keys of whichever twenty-server `docker compose` finds. The rotation itself is the
    // in-app check (docs/stack-contract.md, upgrade hooks section).
    it('init --rotate --json with the local instance off is the twenty-off outcome', async () => {
      const reloadHermes = vi.fn(async () => ({ success: true }));
      const local: TwentyWorkspace = {
        slug: 'main',
        local: true,
        url: 'http://twenty-server:3000',
        workspaceUrl: '',
        access: 'write',
        skippedReason: null,
        hasReadKey: true,
        hasWriteKey: true,
      };
      const result = await rekeyLocalTwenty({
        root: () => root!,
        listWorkspaces: async () => [local],
        scriptEnv: async () => env,
        runScript: localRunScript(root!),
        reloadHermes,
        log: () => undefined,
      });
      expect(result).toMatchObject({ ok: false, reason: 'twenty-off' });
      expect(reloadHermes).not.toHaveBeenCalled();
    });

    it('adds a workspace, rejects a bad key, and removes the workspace', async () => {
      const input = {
        slug: 'stack-test',
        url: baseUrl,
        keyRw: GOOD_KEY,
        keyRo: '',
        access: 'write' as const,
        replace: false,
      };
      const added = await connectTwentyWorkspace(localRunScript(root!), env, input);
      // A stack before v0.3.18 prints a "TWENTY_KEY_RW: Twenty accepts it" line; v0.3.18 none.
      // With TWENTY_MCP_ENABLED off in .env, add turns it on after addon.sh's reload, so a reload
      // is still owed (the pending restart line twentyService adds).
      expect(added).toMatchObject({ ok: true, reloadOwed: true });
      const store = path.join(tmp, 'addons', 'twenty');
      const file = path.join(store, 'instances', 'stack-test.json');
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ url: baseUrl, access: 'write' });
      expect(fs.readFileSync(path.join(store, 'secrets', 'stack-test.key_rw'), 'utf8').trim()).toBe(GOOD_KEY);
      expect(fs.readFileSync(path.join(tmp, '.env'), 'utf8')).toContain('TWENTY_MCP_ENABLED=1');

      expect(await connectTwentyWorkspace(localRunScript(root!), env, input)).toMatchObject({ ok: false, reason: 'exists' });

      const rejected = await connectTwentyWorkspace(localRunScript(root!), env, { ...input, slug: 'bad', keyRw: BAD_KEY });
      expect(rejected).toMatchObject({ ok: false, reason: 'rejected', key: 'RW', status: 401 });
      expect(fs.existsSync(path.join(store, 'instances', 'bad.json'))).toBe(false);

      const noCatalog = await connectTwentyWorkspace(localRunScript(root!), env, { ...input, slug: 'meta', keyRw: NO_CATALOG_KEY });
      expect(noCatalog).toMatchObject({ ok: false, reason: 'no-catalog' });
      expect(fs.existsSync(path.join(store, 'instances', 'meta.json'))).toBe(false);

      // stdin is ignored, so the script reports the missing terminal before the missing key.
      const noKey = await connectTwentyWorkspace(localRunScript(root!), env, { ...input, slug: 'nokey', keyRw: '' });
      expect(noKey).toMatchObject({ ok: false, reason: 'invalid', message: expect.stringContaining('TWENTY_KEY_RW') });

      // Open Twenty's sign-in link (CR 0023 R4): a remote workspace is refused with exit 2
      // (`bad_input` through jl_die, stack v0.3.23; exit 1 before), nothing on stdout and the
      // reason on stderr. twentyLoginLink reads any non-zero exit it didn't time out on as `failed`.
      const out: string[] = [];
      const err: string[] = [];
      const code = await localRunScript(root!)('scripts/crm.sh', ['login-link', '--slug', 'stack-test'], {
        env,
        timeoutMs: 60_000,
        timeoutLine: 'timed out',
        onStdout: (line) => out.push(line),
        onStderr: (line) => err.push(line),
      });
      expect({ code, out }).toEqual({ code: 2, out: [] });
      expect(err.join('\n')).toContain("isn't on the local instance");

      // With the flag on, v0.3.18's addon.sh reload covers a second workspace and a remove.
      const second = await connectTwentyWorkspace(localRunScript(root!), env, { ...input, slug: 'second' });
      expect(second).toMatchObject({ ok: true, reloadOwed: false });
      expect(await disconnectTwentyWorkspace(localRunScript(root!), env, 'second')).toEqual({ reloadOwed: false });

      expect(await disconnectTwentyWorkspace(localRunScript(root!), env, 'stack-test')).toEqual({ reloadOwed: false });
      expect(fs.existsSync(file)).toBe(false);
      await expect(disconnectTwentyWorkspace(localRunScript(root!), env, 'stack-test')).rejects.toThrow(
        /no (?:workspace '|instance )stack-test/
      );

      // Every compose call went to the stub, on the test's own project name.
      const calls = fs.existsSync(dockerLog) ? fs.readFileSync(dockerLog, 'utf8').trim().split('\n').filter(Boolean) : [];
      for (const call of calls) expect(call).toMatch(new RegExp(`project=${STUB_PROJECT}$`));
      // Stack v0.3.18's addon.sh reloads Hermes after each connect and disconnect.
      expect(calls.filter((call) => call.includes('run --rm -e HERMES_BOOTSTRAP_FORCE=1 hermes-api-bootstrap'))).toHaveLength(4);
    });
  }
);
