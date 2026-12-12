import type { ComposeInventoryProject, ComposeInventorySnapshot } from '../../../shared/types/composeInventory';
import { dockerService, type DockerComposeConfig } from '../dockerService';

export function mapComposeInventory(configs: DockerComposeConfig[]): ComposeInventoryProject[] {
  return configs.map((config) => ({
    id: config.id,
    name: config.name,
    status: config.status,
    path: config.path,
    services: config.services.map((service) => ({
      name: service.name,
      status: service.status,
      ports: [...service.ports],
    })),
  }));
}

export async function readComposeInventory(): Promise<ComposeInventorySnapshot> {
  const engineRunning = await dockerService.isDockerRunning().catch(() => false);
  if (!engineRunning) {
    return { engineRunning: false, projects: [] };
  }
  const configs = await dockerService.getComposeConfigs().catch((): DockerComposeConfig[] => []);
  return {
    engineRunning: true,
    projects: mapComposeInventory(configs),
  };
}
