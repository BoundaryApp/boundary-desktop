/**
 * A throwaway container of the stack's own Hermes image, for stack tests that start a gateway or
 * file board tasks. The live container is left alone: its service manager runs the gateway, and its
 * home holds the user's board. This one only sleeps, on a network of the test's own, mounts nothing
 * and is given no keys. The stack only has to be installed, not running. Its overlays aren't in the
 * image, so what they add can't be tested here.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { portsForIsolationMode } from '../../../../shared/assistantStackConstants';
import { defaultStackRoot, execInHermes, type StackTarget } from './stackHarness';

export interface ThrowawayHermes {
  /** The harness's target, pointed at this container. */
  target: StackTarget;
  /** Runs `hermes <args>` in the container's own home and resolves with its output, or throws. */
  hermes(args: string[], timeoutMs?: number): Promise<string>;
  /** Removes the container this call started. */
  remove(): void;
}

const HOME = '/tmp/boundary-stack-hermes';

const run = (docker: string, args: string[]): string =>
  execFileSync(docker, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 }).trim();

export interface StackImages {
  target: StackTarget;
  hermes: string;
  llmProxy: string;
}

/** The images an installed stack's containers were made from, running or not; else why there are none. */
export function findStackImages(): StackImages | { reason: string } {
  const root = process.env.BOUNDARY_ASSISTANT_ROOT?.trim() || defaultStackRoot();
  if (!root || !fs.existsSync(path.join(root, 'docker-compose.yml'))) return { reason: 'no stack folder (set BOUNDARY_ASSISTANT_ROOT)' };
  const docker = process.env.BOUNDARY_STACK_DOCKER?.trim() || 'docker';
  const imageOf = (service: string): string | null => {
    try {
      const names = run(docker, [
        'ps', '-a',
        '--filter', `label=com.docker.compose.service=${service}`,
        '--filter', `label=com.docker.compose.project.working_dir=${root}`,
        '--format', '{{.Names}}',
      ]);
      const name = names.split('\n').find(Boolean);
      return name ? run(docker, ['inspect', '-f', '{{.Config.Image}}', name]) : null;
    } catch {
      return null;
    }
  };
  const hermes = imageOf('hermes');
  const llmProxy = imageOf('llm-proxy');
  if (!hermes || !llmProxy) return { reason: `no hermes and llm-proxy containers for ${root}` };
  const isolation = 'default-ports';
  return { target: { root, docker, container: '', isolation, ports: portsForIsolationMode(isolation) }, hermes, llmProxy };
}

/** A network of the test's own. */
export function makeThrowawayNetwork(docker: string): { name: string; remove(): void } {
  const name = `boundary-stack-net-${randomBytes(4).toString('hex')}`;
  run(docker, ['network', 'create', name]);
  return { name, remove: () => void run(docker, ['network', 'rm', name]) };
}

export async function startThrowawayHermes(
  live: StackTarget,
  place: { image: string; network: string },
  config: Record<string, unknown>,
): Promise<ThrowawayHermes> {
  const docker = (args: string[]): string => run(live.docker, args);
  const name = `boundary-stack-hermes-${randomBytes(4).toString('hex')}`;
  const remove = (): void => {
    try {
      docker(['rm', '-f', '-v', name]);
    } catch {
      // --rm may already have removed it.
    }
  };
  const target = { ...live, container: name };
  try {
    docker([
      'run', '-d', '--rm', '--init',
      '--name', name,
      '--network', place.network,
      '--user', 'hermes',
      '--entrypoint', 'sleep',
      '-e', `HERMES_HOME=${HOME}`,
      '-e', `HERMES_KANBAN_HOME=${HOME}`,
      '-e', `HERMES_WRITE_SAFE_ROOT=${HOME}`,
      '-e', 'HERMES_GATEWAY_NO_SUPERVISE=1',
      place.image,
      'infinity',
    ]);
    // Hermes reads config.yaml as YAML, which JSON is.
    const made = await execInHermes(target, ['sh', '-c', `mkdir -p ${HOME} && cat > ${HOME}/config.yaml`], { input: JSON.stringify(config) });
    if (made.code !== 0) throw new Error(`couldn't write a config in ${name}: ${made.stderr.trim()}`);
  } catch (error) {
    remove();
    throw error;
  }
  return {
    target,
    async hermes(args, timeoutMs) {
      const out = await execInHermes(target, ['hermes', ...args], { timeoutMs });
      if (out.code !== 0) throw new Error(`hermes ${args.slice(0, 2).join(' ')} exited ${out.code}: ${(out.stderr || out.stdout).trim().slice(-600)}`);
      return out.stdout;
    },
    remove,
  };
}
