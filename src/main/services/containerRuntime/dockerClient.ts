import Docker from 'dockerode';
import { hasStackCapability } from '../stackHost/capabilities';
import { dockerodeOptionsFromApiEndpoint } from './apiEndpoint';
import { getContainerRuntime, runtimeGeneration } from './resolveContainerRuntime';

// The one dockerode client main uses to talk to the engine directly (resource figures, the
// compose inventory, add-on host facts). Compose and the CLI go through `runCli` instead.

let cached: { docker: Docker; endpoint: string; generation: number } | null = null;

/**
 * The client for the resolved runtime's API endpoint, or null when the engine isn't on this
 * machine. After `resetContainerRuntimeCache` the next call resolves again, because the engine
 * can change: Retry and make-room re-probe system Docker before the bundled machine. A new
 * endpoint gets a new client; the same endpoint keeps the old one. Rejects when no runtime
 * resolves.
 */
export async function dockerClient(): Promise<Docker | null> {
  if (!hasStackCapability('engineControl')) return null;
  const generation = runtimeGeneration();
  if (cached?.generation === generation) return cached.docker;
  const runtime = await getContainerRuntime();
  const docker =
    cached?.endpoint === runtime.apiEndpoint ? cached.docker : new Docker(dockerodeOptionsFromApiEndpoint(runtime.apiEndpoint));
  // A reset during the resolve can mean this runtime is already the old one: use it, don't keep it.
  if (runtimeGeneration() === generation) cached = { docker, endpoint: runtime.apiEndpoint, generation };
  return docker;
}

/** {@link dockerClient}, with a failed resolve as null too. */
export async function getDockerClient(): Promise<Docker | null> {
  try {
    return await dockerClient();
  } catch {
    return null;
  }
}
