/**
 * Stack contract: **Open in OpenCode** signs a browser in through OpenCode's pairing calls. Runs
 * only under `bun run test:stack`.
 *
 * Throwaway containers on the live `opencode`'s image, with a made-up password and no mounts. Set
 * BOUNDARY_STACK_OPENCODE_IMAGE to an OpenCode image to run it without a running stack. The port
 * is published on loopback, because the cookie's name follows the port the browser asked for.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { pollUntil } from '../../../pollUntil';
import { openTaskInOpenCode } from '../coding/openCodeBrowserOpen';
import { openCodeClient } from '../coding/openCodeClient';
import { probeStack, skipNote } from './stackHarness';

vi.mock('electron', () => ({ shell: { openExternal: vi.fn() } }));
vi.mock('../../../persistDebugLog', () => ({ persistDebugLog: vi.fn() }));

const run = promisify(execFile);
const named = process.env.BOUNDARY_STACK_OPENCODE_IMAGE?.trim();
const probe = await probeStack();
const docker = probe.ok ? probe.target.docker : process.env.BOUNDARY_STACK_DOCKER?.trim() || 'docker';
const image = named || (probe.ok ? await liveImage(probe.target.root) : '');
const note = image ? '' : probe.ok ? ' (skipped: opencode is not running)' : skipNote(probe);

async function liveImage(root: string): Promise<string> {
  const { stdout } = await run(docker, [
    'ps',
    '--filter', 'label=com.docker.compose.service=opencode',
    '--filter', `label=com.docker.compose.project.working_dir=${root}`,
    '--format', '{{.Image}}',
  ]);
  return stdout.split('\n')[0].trim();
}

describe.skipIf(!image)(`Open in OpenCode's sign-in${note}`, () => {
  const name = `boundary-test-pair-${randomBytes(4).toString('hex')}`;
  let port = 0;

  const connect = (password: string) => openCodeClient({ port, password });
  const remove = () => run(docker, ['rm', '-f', name]).catch((): void => undefined);

  async function start(password: string): Promise<void> {
    await remove();
    await run(docker, [
      'run', '-d', '--init', '--name', name, '-p', `127.0.0.1:${port || ''}:4096`,
      '-e', `OPENCODE_SERVER_PASSWORD=${password}`, '-e', 'OPENCODE_DISABLE_AUTOUPDATE=1',
      '-e', 'OPENCODE_CONFIG_CONTENT={"enabled_providers":["local"]}', '-e', 'OPENCODE_UID=1000', '-e', 'OPENCODE_GID=1000',
      image, 'serve', '--hostname', '0.0.0.0', '--port', '4096',
    ]);
    const { stdout } = await run(docker, ['port', name, '4096']);
    port = Number(stdout.split('\n')[0].split(':').at(-1));
    const client = await connect(password);
    const up = async () => (await client.getJson('/api/info').catch((): null => null)) !== null;
    await pollUntil({ check: up, timeoutMs: 40_000, intervalMs: 250 });
  }

  /** Presses the link, then asks for the page as a browser holding `cookie` would. */
  async function press(password: string, cookie?: string): Promise<{ location?: string; set?: string }> {
    let page = '';
    const openExternal = async (url: string): Promise<void> => void (page = url);
    expect(await openTaskInOpenCode('ses_madeup', { client: () => connect(password), openExternal })).toEqual({ success: true });
    return new Promise((resolve, reject) => {
      http
        .get(page, { headers: cookie ? { Cookie: cookie } : {}, agent: false }, (res) => {
          res.resume();
          resolve({ location: res.headers.location, set: res.headers['set-cookie']?.[0] });
        })
        .on('error', reject);
    });
  }
  const asked = async (cookie?: string): Promise<number> =>
    (await fetch(`http://127.0.0.1:${port}/api/info`, { headers: cookie ? { Cookie: cookie } : {} })).status;

  beforeAll(() => start('first-made-up'), 60_000);
  afterAll(remove);

  it('pairs once, keeps the sign-in over a recreate, and pairs again after a password change', async () => {
    const first = await press('first-made-up');
    expect(first.location).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${port}/server/[\\w-]+/session/ses_madeup$`));
    expect(first.set).toMatch(new RegExp(`^opencode_session_${port}=[^;]+; .*HttpOnly`));
    const cookie = first.set!.split(';')[0];
    expect([await asked(), await asked(cookie)]).toEqual([401, 200]);
    expect((await press('first-made-up', cookie)).set).toBeUndefined();

    await start('first-made-up');
    expect((await press('first-made-up', cookie)).set).toBeUndefined();

    await start('second-made-up');
    expect(await asked(cookie)).toBe(401);
    expect((await press('second-made-up', cookie)).set).toBeTruthy();
  }, 120_000);

  it('takes a code once, and serves the web UI at the session’s address', async () => {
    const client = await connect('second-made-up');
    const paired = await fetch(`${client.base}/api/pair`, { method: 'POST', headers: client.headers });
    const { code } = (await paired.json()) as { code: string };
    const use = async () =>
      (await fetch(`${client.base}/auth/connect/${code}`, { headers: { Accept: 'text/html' }, redirect: 'manual' })).status;
    expect([await use(), await use()]).toEqual([302, 401]);
    const { location } = await press('second-made-up');
    expect((await fetch(location!)).headers.get('content-type')).toContain('text/html');
  });
});
