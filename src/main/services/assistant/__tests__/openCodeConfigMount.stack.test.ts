/**
 * Stack contract: OpenCode keeps reading Boundary's config after a model change, and without a
 * config it has no model to use. Runs only under `bun run test:stack`.
 *
 * Throwaway containers run on the live `opencode`'s image with no network, a config in a temp
 * folder mounted as the stack mounts it, and the environment Boundary's overlay adds. The last
 * case reads the live container's config and changes nothing.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { load } from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pollUntil } from '../../../pollUntil';
import { localStackFiles } from '../../stackHost/localStackHost';
import { applyLlmConnectionToProjectFiles, OPENCODE_CONFIG_REL } from '../applyLlmToProjectEnv';
import { projectEnvViaFiles } from '../projectEnv';
import { probeStack, skipNote } from './stackHarness';

const run = promisify(execFile);
const probe = await probeStack();
const docker = probe.ok ? probe.target.docker : 'docker';
const live = probe.ok ? await liveOpenCode(probe.target.root) : null;
const note = probe.ok && !live ? ' (skipped: opencode is not running)' : skipNote(probe);
const MOUNTED = '/etc/opencode/opencode.json';
const PASSWORD = 'stack-test';

interface Message {
  type: string;
  model?: { providerID: string; id: string };
  error?: { type: string };
}

async function liveOpenCode(root: string): Promise<{ name: string; image: string } | null> {
  const { stdout } = await run(docker, [
    'ps',
    '--filter',
    'label=com.docker.compose.service=opencode',
    '--filter',
    `label=com.docker.compose.project.working_dir=${root}`,
    '--format',
    '{{.Names}} {{.Image}}',
  ]);
  const [name, image] = (stdout.split('\n')[0] ?? '').trim().split(' ');
  return name && image ? { name, image } : null;
}

function overlayEnvironment(): string[] {
  const text = fs
    .readFileSync(path.join(__dirname, '../../../../../resources/assistant/docker-compose.boundary.yml'), 'utf8')
    .replaceAll(/!(override|reset)\b/g, '');
  return (load(text) as { services: { opencode: { environment: string[] } } }).services.opencode.environment;
}

describe.skipIf(!live)(`OpenCode's config mount${note}`, () => {
  const containers: string[] = [];
  let root: string;

  async function start(mounts: string[], added = overlayEnvironment()): Promise<string> {
    const name = `boundary-test-opencode-${randomBytes(4).toString('hex')}`;
    containers.push(name);
    const env = [
      ...added,
      `OPENCODE_CONFIG=${MOUNTED}`,
      `OPENCODE_SERVER_PASSWORD=${PASSWORD}`,
      'OPENCODE_DISABLE_AUTOUPDATE=1',
      // The image's entrypoint exits without them.
      'OPENCODE_UID=1000',
      'OPENCODE_GID=1000',
    ];
    await run(docker, [
      'run', '-d', '--rm', '--init', '--name', name, '--network', 'none',
      ...env.flatMap((line) => ['-e', line]),
      ...mounts.flatMap((mount) => ['-v', mount]),
      live!.image, 'serve', '--hostname', '127.0.0.1', '--port', '4096',
    ]);
    return name;
  }

  /** An OpenCode API call from inside the container, `body` making it a POST; null while it fails. */
  async function call(name: string, urlPath: string, body?: string): Promise<unknown> {
    const auth = Buffer.from(`opencode:${PASSWORD}`).toString('base64');
    const post = body === undefined ? [] : ['--header', 'Content-Type: application/json', '--post-data', body];
    try {
      const { stdout } = await run(docker, [
        'exec', name, 'wget', '-qO-', ...post, '--header', `Authorization: Basic ${auth}`, `http://127.0.0.1:4096${urlPath}`,
      ]);
      return stdout ? JSON.parse(stdout) : {};
    } catch {
      return null;
    }
  }

  /**
   * Where a new task in `folder` goes: `provider/model`, or the error it ends with. It sends a
   * prompt, which can't leave the container. `GET /api/model/default` would be simpler, but it
   * names a hosted model for a moment while OpenCode loads, which a prompt never uses.
   */
  async function taskRoute(name: string, folder: string): Promise<string> {
    const wait = { timeoutMs: 25_000, intervalMs: 300 };
    let id = '';
    let route = 'no answer';
    await pollUntil({
      check: async () => {
        const created = await call(name, '/api/session', JSON.stringify({ location: { directory: folder } }));
        id = (created as { data?: { id?: string } } | null)?.data?.id ?? '';
        return id !== '';
      },
      ...wait,
    });
    await call(name, `/api/session/${id}/prompt`, JSON.stringify({ text: 'say ok' }));
    await pollUntil({
      check: async () => {
        const answer = (await call(name, `/api/session/${id}/message`)) as { data?: Message[] } | null;
        for (const { type, model, error } of answer?.data ?? []) {
          if (type === 'assistant' && model) route = `${model.providerID}/${model.id}`;
          else if (type === 'idle' && error && route === 'no answer') route = error.type;
        }
        return route !== 'no answer';
      },
      ...wait,
    });
    return route;
  }

  async function applyModel(modelId: string): Promise<void> {
    const files = localStackFiles({ stackRoot: root, userContentRoot: () => path.join(root, 'data') });
    await applyLlmConnectionToProjectFiles(files, projectEnvViaFiles(files), {
      endpointUrl: 'http://127.0.0.1:1234/v1',
      apiKey: 'unused',
      modelId,
    });
  }

  beforeAll(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-config-')));
    fs.mkdirSync(path.join(root, 'opencode'));
    fs.copyFileSync(
      path.join((probe as { target: { root: string } }).target.root, 'opencode', 'opencode.json'),
      path.join(root, 'opencode', 'opencode.json')
    );
    await applyModel('first');
  });

  afterAll(async () => {
    await Promise.all(containers.map((name) => run(docker, ['rm', '-f', name]).catch((): void => undefined)));
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('a running OpenCode uses the new model: at once in a new folder, after a reload in an open one', async () => {
    const name = await start([`${path.join(root, OPENCODE_CONFIG_REL)}:${MOUNTED}:ro`]);
    expect(await taskRoute(name, '/tmp')).toBe('local/first');
    await applyModel('second');
    expect(await taskRoute(name, '/home')).toBe('local/second');
    expect(await call(name, '/api/location/reload', '')).not.toBeNull();
    expect(await taskRoute(name, '/tmp')).toBe('local/second');
  });

  it('without a config a task fails instead of using a hosted model', async () => {
    const [restricted, unrestricted] = await Promise.all([start([]), start([], [])]);
    expect(await Promise.all([taskRoute(restricted, '/tmp'), taskRoute(unrestricted, '/tmp')])).toEqual([
      'provider.no-route',
      // What the overlay's setting prevents.
      expect.stringMatching(/^opencode\//),
    ]);
  });

  it('the live OpenCode reads the config in the stack folder', async () => {
    const wanted = fs.readFileSync(path.join((probe as { target: { root: string } }).target.root, OPENCODE_CONFIG_REL), 'utf8');
    const seen = await run(docker, ['exec', live!.name, 'cat', MOUNTED]).then(({ stdout }) => stdout, () => 'unreadable');
    // Compared as a yes or no, so a failure doesn't print the config.
    expect(seen === wanted).toBe(true);
  });
});
