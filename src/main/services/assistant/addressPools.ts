import { errorText } from '../../../shared/utils/errorText';
import {
  ADDRESS_POOLS_EXHAUSTED,
  UNUSED_NETWORK_PROJECTS_LABEL,
} from '../../../shared/startupErrors';
import type { ContainerRuntime } from '../containerRuntime/types';

/**
 * Docker gives each Compose network a subnet from a fixed set of address pools, and a stopped
 * project keeps its networks (Boundary's own quit runs `compose stop`). Once every pool is
 * taken, `up` fails to create the stack's network. This names the Compose projects whose
 * networks have no running container, so the start-up screen can say which ones to remove.
 * It only reads; nothing is removed.
 */

const COMPOSE_PROJECT_LABEL = 'com.docker.compose.project';

export function isAddressPoolsExhausted(error: unknown): boolean {
  return ADDRESS_POOLS_EXHAUSTED.test(errorText(error));
}

type InspectedNetwork = {
  Labels?: Record<string, string> | null;
  Containers?: Record<string, unknown> | null;
};

/**
 * Project names from `docker network inspect` output whose networks have no running container
 * attached (a stopped container keeps its network but has no endpoint on it). `exclude` is the
 * project being started. Sorted, without repeats; `[]` for output that isn't Docker's.
 */
export function unusedNetworkProjects(inspectJson: string, exclude: string): string[] {
  let networks: unknown;
  try {
    networks = JSON.parse(inspectJson);
  } catch {
    return [];
  }
  if (!Array.isArray(networks)) return [];
  const names = new Set<string>();
  for (const network of networks as InspectedNetwork[]) {
    const project = network?.Labels?.[COMPOSE_PROJECT_LABEL];
    if (!project || project === exclude) continue;
    if (Object.keys(network.Containers ?? {}).length > 0) continue;
    names.add(project);
  }
  return [...names].sort();
}

export type RunEngineCli = (
  runtime: ContainerRuntime,
  args: string[],
  options: { timeout: number }
) => Promise<{ stdout: string }>;

/**
 * Lists them with `network ls` and `network inspect`. Docker only: Podman's inspect output
 * doesn't say which containers use a network. Any failure gives `[]`.
 */
export async function listUnusedNetworkProjects(
  runtime: ContainerRuntime,
  run: RunEngineCli,
  exclude: string
): Promise<string[]> {
  if (runtime.kind !== 'docker') return [];
  try {
    const { stdout: ids } = await run(
      runtime,
      ['network', 'ls', '-q', '--filter', `label=${COMPOSE_PROJECT_LABEL}`],
      { timeout: 15_000 }
    );
    const idList = ids.split(/\s+/).filter(Boolean);
    if (idList.length === 0) return [];
    const { stdout } = await run(runtime, ['network', 'inspect', ...idList], { timeout: 15_000 });
    return unusedNetworkProjects(stdout, exclude);
  } catch {
    return [];
  }
}

/** The error with a line naming those projects added, for the start-up screen's copy. */
export function withUnusedNetworkProjects(error: unknown, projects: string[]): Error {
  const message = errorText(error);
  if (projects.length === 0) return error instanceof Error ? error : new Error(message);
  return new Error(`${message}\n\n${UNUSED_NETWORK_PROJECTS_LABEL}${projects.join(', ')}`);
}
