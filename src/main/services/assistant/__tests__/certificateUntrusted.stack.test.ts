/**
 * Stack contract: `certificate_untrusted` (CR 0062 R2, stack v0.3.25). Runs the real `crm.sh`,
 * `addon.sh` and `budget.sh` through Boundary's clients against an HTTPS server on 127.0.0.1 with a
 * self-signed certificate, and checks that each names the certificate rather than an unreachable
 * server. The Twenty case first connects with `CURL_CA_BUNDLE` naming that certificate, so the same
 * address is accepted once it is trusted, then signs in with Python, which doesn't trust it.
 *
 * `ENV_FILE` and `ASSISTANT_DATA_ROOT` point at a temp folder and `docker` is a stub, as in
 * crmScript.stack.test.ts, so nothing in the stack tree or a compose project changes. Needs only the
 * stack's checkout, `bash`, `curl`, `python3` and `openssl`.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createActualService } from '../../addons/actualAddon';
import { runAddonScript, runAddonScriptPlain } from '../../addons/addonScript';
import { listMemberKeys } from '../../addons/crmKeys';
import { connectTwentyWorkspace } from '../../addons/crmScript';
import { connectVikunjaInstance } from '../../addons/vikunjaInstances';
import { localStackFiles } from '../../stackHost/localStackHost';
import { localRunScript } from '../../stackHost/localScript';
import { defaultStackRoot } from './stackHarness';

const root = process.env.BOUNDARY_ASSISTANT_ROOT?.trim() || defaultStackRoot() || '';

/** Whether the checkout names the error at all: v0.3.24 and older answer `server_unreachable`. */
function namesTheError(): boolean {
  try {
    return fs.readFileSync(path.join(root, 'scripts', 'lib', 'key_protocol.py'), 'utf8').includes('certificate_untrusted');
  } catch {
    return false;
  }
}
const ready = namesTheError();

const STUB_DOCKER = `#!/bin/bash
echo "docker $* | project=\${COMPOSE_PROJECT_NAME:-}" >> "$STUB_LOG"
exit 0
`;
const STUB_PROJECT = 'boundary-certificate-stack-test';
const KEY = 'made-up-key-for-the-stack-test';
const CATALOG_TOOLS = ['get_tool_catalog', 'learn_tools', 'execute_tool'];

describe.skipIf(!ready)(`a certificate that doesn't verify${ready ? '' : ' (skipped: no stack checkout at v0.3.25 or later)'}`, () => {
  let server: https.Server;
  let baseUrl = '';
  let tmp = '';
  let cert = '';
  let env: NodeJS.ProcessEnv;
  const runScript = localRunScript(root);
  const files = () => localStackFiles({ stackRoot: tmp, userContentRoot: () => tmp });

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'certificate-stack-test-'));
    cert = path.join(tmp, 'cert.pem');
    const key = path.join(tmp, 'key.pem');
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
        '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert],
      { stdio: 'ignore' }
    );
    // Answers MCP as crm.sh checks a hosted Twenty. A caller that refuses the certificate never gets here.
    server = https.createServer({ cert: fs.readFileSync(cert), key: fs.readFileSync(key) }, (req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk: string) => (body += chunk));
      req.on('end', () => {
        const request = JSON.parse(body || '{}') as { id?: number; method?: string };
        const result = request.method === 'tools/list' ? { tools: CATALOG_TOOLS.map((name) => ({ name })) } : {};
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id ?? null, result }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;

    fs.writeFileSync(path.join(tmp, '.env'), '');
    fs.mkdirSync(path.join(tmp, 'bin'));
    fs.writeFileSync(path.join(tmp, 'bin', 'docker'), STUB_DOCKER, { mode: 0o755 });
    // No SSL_CERT_FILE or CURL_CA_BUNDLE from this shell: either could change what is trusted.
    env = {
      PATH: `${path.join(tmp, 'bin')}:${process.env.PATH ?? ''}`,
      STUB_LOG: path.join(tmp, 'docker.log'),
      COMPOSE_PROJECT_NAME: STUB_PROJECT,
      HOME: tmp,
      ENV_FILE: path.join(tmp, '.env'),
      ASSISTANT_DATA_ROOT: tmp,
      STACK_PYTHON: 'host',
    };
  });

  afterAll(async () => {
    server?.closeAllConnections();
    await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('Twenty: connecting and signing in for a key both name the certificate', { timeout: 180_000 }, async () => {
    const input = { slug: 'cert-test', url: baseUrl, keyRw: KEY, keyRo: '', access: 'write' as const, replace: false };
    expect(await connectTwentyWorkspace(runScript, env, input)).toMatchObject({ ok: false, reason: 'certificate' });

    const trusted = { ...env, CURL_CA_BUNDLE: cert };
    expect(await connectTwentyWorkspace(runScript, trusted, input)).toMatchObject({ ok: true });

    const owner = { email: 'owner@example.com', password: 'made-up-password' };
    await expect(
      listMemberKeys({ runScript, env }, { slug: 'cert-test', name: 'Ada', owner, ownerStdin: true, jsonLines: true })
    ).rejects.toMatchObject({ reason: 'certificate' });
  });

  it('Vikunja: connecting a list store names the certificate and saves nothing', { timeout: 180_000 }, async () => {
    const result = await connectVikunjaInstance(
      {
        run: (script, args, options = {}) => runAddonScript({ runScript, env, script, args, ...options }),
        plain: (args, options = {}) => runAddonScriptPlain({ runScript, env, script: 'addon.sh', args, ...options }),
        files,
        enable: () => Promise.reject(new Error('not reached: the connect fails first')),
        exclusive: (work) => work(),
        afterChange: async () => undefined,
        log: () => undefined,
      },
      { slug: 'cert-test', url: baseUrl, access: 'write', tokenRo: '', tokenRw: KEY, replace: false }
    );
    expect(result).toMatchObject({ ok: false, reason: 'certificate_untrusted', saved: false });
  });

  it('Actual: listing a server’s budgets names the certificate', { timeout: 180_000 }, async () => {
    const service = createActualService({
      paths: () => ({ root, dataRoot: tmp }),
      files: files(),
      run: (script, args, options = {}) => runAddonScript({ runScript, env, script, args, ...options }),
      runPlain: (script, args, options = {}) => runAddonScriptPlain({ runScript, env, script, args, ...options }),
      exclusive: (work) => work(),
      log: () => undefined,
    });
    expect(await service.serverBudgets({ server: baseUrl, password: 'made-up-password' })).toMatchObject({
      ok: false,
      error: 'certificate_untrusted',
    });
  });

  it('every compose call went to the stub', () => {
    const log = path.join(tmp, 'docker.log');
    const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : [];
    for (const call of calls) expect(call).toMatch(new RegExp(`project=${STUB_PROJECT}$`));
  });
});
