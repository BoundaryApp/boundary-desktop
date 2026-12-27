import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stackFilesAt } from '../../stackHost/activeStack';
import type { StackCommands } from '../../stackHost/types';
import {
  ambiguousWorkspaceText,
  lookUpTwentyWorkspace,
  syncTwentyWorkspaceIdentity,
  type WorkspaceIdentityDeps,
} from '../twentyWorkspaceIdentity';
import { HOSTED_SETTINGS, LOCAL_SETTINGS, twentyWorkspacesDir, writeTwentyWorkspace } from './twentyStoreFixtures';

const KEY = 'rw-secret-key-123';
const WS_ID = '3f2a6c1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b';

type Reply = Response | (() => Response) | Error;

/** A fetch that answers each request with the next reply and records what it was sent. */
function fakeFetch(...replies: Reply[]) {
  const sent: Array<{ url: string; auth: string; query: string }> = [];
  const doFetch = (async (url: string, init: RequestInit) => {
    sent.push({
      url,
      auth: (init.headers as Record<string, string>).authorization,
      query: (JSON.parse(String(init.body)) as { query: string }).query,
    });
    const reply = replies.shift();
    if (!reply) throw new Error('no reply left');
    if (reply instanceof Error) throw reply;
    return typeof reply === 'function' ? reply() : reply;
  }) as unknown as typeof fetch;
  return { doFetch, sent };
}

const workspace = (value: unknown) => Response.json({ data: { currentWorkspace: value } });

describe('lookUpTwentyWorkspace', () => {
  it('asks /metadata for the workspace with the key and returns its id and custom address', async () => {
    const { doFetch, sent } = fakeFetch(
      workspace({ id: WS_ID, workspaceUrls: { subdomainUrl: 'https://acme.crm.example.com', customUrl: 'https://crm.acme.example' } })
    );
    expect(await lookUpTwentyWorkspace(doFetch, 'https://crm.example.com/mcp/', KEY)).toEqual({
      ok: true,
      id: WS_ID,
      workspaceUrl: 'https://crm.acme.example',
    });
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe('https://crm.example.com/metadata');
    expect(sent[0].auth).toBe(`Bearer ${KEY}`);
    expect(sent[0].query).toContain('currentWorkspace { id workspaceUrls');
  });

  it('takes the subdomain address when there is no custom one, and ignores an address that isn’t http(s)', async () => {
    const { doFetch } = fakeFetch(
      workspace({ id: WS_ID, workspaceUrls: { subdomainUrl: 'https://acme.crm.example.com', customUrl: null } }),
      workspace({ id: WS_ID, workspaceUrls: { subdomainUrl: 'javascript:alert(1)', customUrl: 'https://user:pw@x.example' } })
    );
    expect(await lookUpTwentyWorkspace(doFetch, 'https://crm.example.com', KEY)).toMatchObject({ workspaceUrl: 'https://acme.crm.example.com' });
    expect(await lookUpTwentyWorkspace(doFetch, 'https://crm.example.com', KEY)).toEqual({ ok: true, id: WS_ID, workspaceUrl: null });
  });

  it('asks again for the id alone when Twenty won’t answer workspaceUrls', async () => {
    const { doFetch, sent } = fakeFetch(
      Response.json({ errors: [{ message: 'Cannot query field "workspaceUrls"' }], data: null }),
      workspace({ id: WS_ID })
    );
    expect(await lookUpTwentyWorkspace(doFetch, 'https://crm.example.com', KEY)).toEqual({ ok: true, id: WS_ID, workspaceUrl: null });
    expect(sent.map((s) => s.query)).toEqual(['query { currentWorkspace { id workspaceUrls { subdomainUrl customUrl } } }', 'query { currentWorkspace { id } }']);
  });

  it('counts HTTP 401 and 403 and an unauthenticated error as refused', async () => {
    const { doFetch } = fakeFetch(
      new Response('', { status: 401 }),
      new Response('', { status: 403 }),
      Response.json({ errors: [{ message: 'Unauthenticated', extensions: { code: 'UNAUTHENTICATED' } }] })
    );
    for (let i = 0; i < 3; i += 1) {
      expect(await lookUpTwentyWorkspace(doFetch, 'https://crm.example.com', KEY)).toEqual({ ok: false, outcome: 'refused' });
    }
  });

  it('counts a failed request as unreachable and an answer without a usable id as unexpected', async () => {
    const { doFetch } = fakeFetch(
      new TypeError('fetch failed'),
      new Response('<html>bad gateway</html>', { status: 502 }),
      new Response('<html>ok</html>', { status: 200 }),
      workspace({ id: 'not-a-uuid' }),
      Response.json({ data: { currentWorkspace: null } }),
      Response.json({ errors: [{ message: 'other' }] }),
      Response.json({ errors: [{ message: 'still other' }] })
    );
    const outcomes = [];
    for (let i = 0; i < 6; i += 1) outcomes.push(await lookUpTwentyWorkspace(doFetch, 'https://crm.example.com', KEY));
    expect(outcomes).toEqual([
      { ok: false, outcome: 'unreachable' },
      { ok: false, outcome: 'unreachable' },
      { ok: false, outcome: 'unexpected' },
      { ok: false, outcome: 'unexpected' },
      { ok: false, outcome: 'unexpected' },
      { ok: false, outcome: 'unexpected' },
    ]);
  });
});

describe('syncTwentyWorkspaceIdentity', () => {
  let root: string;
  let dir: string;
  let calls: Array<{ script: string; args: string[]; input?: string }>;
  let exits: { secret: number[]; configure: number };
  let logged: Array<{ message: string; data: Record<string, unknown> }>;

  const runScript: StackCommands['runScript'] = async (script, args, options) => {
    calls.push({ script: path.basename(script), args, input: options.input });
    if (args[0] === 'secret') {
      const code = exits.secret.shift() ?? 2;
      if (code === 0) options.onStdout?.(KEY);
      return code;
    }
    return exits.configure;
  };

  const deps = (doFetch: typeof fetch): WorkspaceIdentityDeps => ({
    files: stackFilesAt(root),
    stack: { runScript, env: {} },
    fetch: doFetch,
    log: (message, data) => logged.push({ message, data }),
  });

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'twenty-identity-'));
    dir = twentyWorkspacesDir(root);
    calls = [];
    exits = { secret: [0], configure: 0 };
    logged = [];
    writeTwentyWorkspace(dir, 'work', { ...HOSTED_SETTINGS, workspace_url: 'https://crm.example.com/' }, { keyRw: KEY });
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('reads the read-write key from the stack and stores the id and the workspace’s own address', async () => {
    const { doFetch, sent } = fakeFetch(
      workspace({ id: WS_ID, workspaceUrls: { subdomainUrl: 'https://acme.crm.example.com', customUrl: null } })
    );
    expect(await syncTwentyWorkspaceIdentity(deps(doFetch), 'work')).toBe('stored');
    expect(calls.map((c) => c.args)).toEqual([
      ['secret', 'twenty', '--instance', 'work', '--level', 'rw'],
      ['configure', 'twenty', '--instance', 'work'],
    ]);
    expect(JSON.parse(calls[1].input ?? '{}')).toEqual({ workspace_id: WS_ID, workspace_url: 'https://acme.crm.example.com/' });
    expect(sent[0].auth).toBe(`Bearer ${KEY}`);
    expect(logged).toEqual([]);
  });

  it('falls back to the read-only key, and uses keys it is given without asking the stack', async () => {
    exits.secret = [2, 0];
    const first = fakeFetch(workspace({ id: WS_ID }));
    expect(await syncTwentyWorkspaceIdentity(deps(first.doFetch), 'work')).toBe('stored');
    expect(calls.slice(0, 2).map((c) => c.args.at(-1))).toEqual(['rw', 'ro']);
    expect(JSON.parse(calls[2].input ?? '{}')).toEqual({ workspace_id: WS_ID });

    calls = [];
    const second = fakeFetch(workspace({ id: WS_ID }));
    await syncTwentyWorkspaceIdentity(deps(second.doFetch), 'work', { ro: 'pasted-ro' });
    expect(second.sent[0].auth).toBe('Bearer pasted-ro');
    expect(calls.map((c) => c.args[0])).toEqual(['configure']);
  });

  it('replaces a stored id that isn’t the key’s workspace, and stores nothing when all agree', async () => {
    writeTwentyWorkspace(
      dir,
      'work',
      { ...HOSTED_SETTINGS, workspace_id: '00000000-0000-4000-8000-000000000000', workspace_url: 'https://acme.crm.example.com/' },
      { keyRw: KEY }
    );
    const urls = { subdomainUrl: 'https://acme.crm.example.com', customUrl: null as string | null };
    expect(await syncTwentyWorkspaceIdentity(deps(fakeFetch(workspace({ id: WS_ID, workspaceUrls: urls })).doFetch), 'work')).toBe('stored');
    expect(JSON.parse(calls[1].input ?? '{}')).toEqual({ workspace_id: WS_ID });

    writeTwentyWorkspace(dir, 'work', { ...HOSTED_SETTINGS, workspace_id: WS_ID, workspace_url: 'https://acme.crm.example.com/' }, { keyRw: KEY });
    calls = [];
    exits.secret = [0];
    expect(await syncTwentyWorkspaceIdentity(deps(fakeFetch(workspace({ id: WS_ID, workspaceUrls: urls })).doFetch), 'work')).toBe('unchanged');
    expect(calls.map((c) => c.args[0])).toEqual(['secret']);
  });

  it('skips this Mac’s workspace, one used from a Circle, and one that isn’t stored', async () => {
    writeTwentyWorkspace(dir, 'main', LOCAL_SETTINGS, { keyRw: KEY });
    fs.writeFileSync(path.join(dir, 'instances', 'shared.json'), JSON.stringify({ endpoint: 'http://host.docker.internal:9000', access: 'read' }));
    const { doFetch, sent } = fakeFetch();
    for (const slug of ['main', 'shared', 'gone', '../work']) {
      expect(await syncTwentyWorkspaceIdentity(deps(doFetch), slug)).toBe('skipped');
    }
    expect(calls).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('logs, without the key, each lookup that stores nothing', async () => {
    exits.secret = [2, 2];
    expect(await syncTwentyWorkspaceIdentity(deps(fakeFetch().doFetch), 'work')).toBe('no_key');
    exits.secret = [0];
    expect(await syncTwentyWorkspaceIdentity(deps(fakeFetch(new Response('', { status: 401 })).doFetch), 'work')).toBe('refused');
    exits.secret = [0];
    exits.configure = 1;
    expect(await syncTwentyWorkspaceIdentity(deps(fakeFetch(workspace({ id: WS_ID })).doFetch), 'work')).toBe('store_failed');
    expect(logged).toEqual([
      { message: 'twenty workspace id not stored', data: { slug: 'work', outcome: 'no_key' } },
      { message: 'twenty workspace id not stored', data: { slug: 'work', outcome: 'refused' } },
      { message: 'twenty workspace id not stored', data: { slug: 'work', outcome: 'store_failed' } },
    ]);
    expect(JSON.stringify(logged)).not.toContain(KEY);
  });

  it('counts a stack that fails to give out the key as having none', async () => {
    exits.secret = [1];
    expect(await syncTwentyWorkspaceIdentity(deps(fakeFetch().doFetch), 'work')).toBe('no_key');
  });
});

describe('ambiguousWorkspaceText', () => {
  it('says to connect the workspace again', () => {
    expect(ambiguousWorkspaceText('work')).toBe(
      'That owner can enter more than one workspace on this server, so the agent stack can’t tell which one is crm-work. Connect crm-work again with a working read-write key so Boundary can store which workspace it is, then try again.'
    );
  });
});
