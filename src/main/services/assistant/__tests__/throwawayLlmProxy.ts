/**
 * A throwaway container of the stack's own llm-proxy image, for stack tests that need llm-proxy
 * pointed at a router on this Mac. The live llm-proxy is left alone: pushing into it would replace
 * the key Boundary pushed, which a test can't read back. The container joins the stack's network
 * with the same `host.docker.internal` mapping, and Hermes reaches it by its name.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { inferenceRouterProxyUrl } from '../../inference/inferenceRouterService';
import { pushLlmProxyUpstream, readLlmProxyStatus } from '../llmProxyAdmin';
import type { StackTarget } from './stackHarness';

export interface ThrowawayLlmProxy {
  /** The container's name, which is its host name on the stack's network. */
  name: string;
  /** Removes the container this call started. */
  remove: () => void;
}

function docker(target: StackTarget, args: string[]): string {
  return execFileSync(target.docker, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 }).trim();
}

/** The running llm-proxy of the stack under test, found the way the harness finds Hermes. */
function liveProxyContainer(target: StackTarget): string | null {
  const names = docker(target, [
    'ps',
    '--filter', 'label=com.docker.compose.service=llm-proxy',
    '--filter', `label=com.docker.compose.project.working_dir=${target.root}`,
    '--format', '{{.Names}}',
  ]);
  return names.split('\n').map((name) => name.trim()).find(Boolean) ?? null;
}

/** The live llm-proxy's image and network. */
function liveProxyPlace(target: StackTarget): { image: string; network: string } {
  const live = liveProxyContainer(target);
  if (!live) throw new Error(`no running llm-proxy for ${target.root}`);
  const image = docker(target, ['inspect', '-f', '{{.Config.Image}}', live]);
  const network = docker(target, ['inspect', '-f', '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}', live])
    .split(/\s+/)
    .find(Boolean);
  if (!network) throw new Error(`${live} is on no network`);
  return { image, network };
}

/** Starts the container and points its chat route at the router on `routerPort`. */
export async function startThrowawayLlmProxy(
  target: StackTarget,
  router: { port: number; token: string },
  /** Where to run it, for a test that doesn't use the live stack. */
  place?: { image: string; network: string }
): Promise<ThrowawayLlmProxy> {
  const name = `boundary-stack-router-${randomBytes(4).toString('hex')}`;
  const adminToken = randomBytes(24).toString('hex');
  const { image, network } = place ?? liveProxyPlace(target);
  const remove = (): void => {
    try {
      docker(target, ['rm', '-f', name]);
    } catch {
      // --rm may already have removed it.
    }
  };
  try {
    // Inside the try: a run that times out may have made its container.
    docker(target, [
      'run', '-d', '--rm',
      '--name', name,
      '--network', network,
      '--add-host', 'host.docker.internal:host-gateway',
      '-e', `LLM_PROXY_ADMIN_TOKEN=${adminToken}`,
      '-e', 'LLM_PROXY_AWAIT_PUSH=chat,lightrag',
      '-e', 'LLM_PROXY_PORT=4000',
      '-e', 'LLM_PROXY_ADMIN_PORT=4001',
      '-e', 'LLM_PROXY_MODEL_DEFAULTS_FILE=',
      '-p', '127.0.0.1::4001',
      image,
    ]);
    const published = docker(target, ['port', name, '4001/tcp']).split('\n')[0] ?? '';
    const adminPort = Number(published.split(':').at(-1));
    if (!Number.isInteger(adminPort) || adminPort <= 0) throw new Error(`no admin port published: ${published}`);
    const admin = { baseUrl: `http://127.0.0.1:${adminPort}`, token: adminToken };

    // The proxy takes a moment to listen; the admin status is the first thing Boundary reads.
    const deadline = Date.now() + 30_000;
    for (;;) {
      const status = await readLlmProxyStatus(admin).catch((): null => null);
      if (status?.ok) break;
      if (Date.now() > deadline) throw new Error('the throwaway llm-proxy never answered its admin API');
      await new Promise<void>((resolve) => setTimeout(resolve, 500));
    }
    const pushed = await pushLlmProxyUpstream(admin, { url: inferenceRouterProxyUrl(router.port), apiKey: router.token });
    if (!pushed.ok) throw new Error('the throwaway llm-proxy refused the router push');
  } catch (error) {
    remove();
    throw error;
  }
  return { name, remove };
}
