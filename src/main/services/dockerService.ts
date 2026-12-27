import Docker from 'dockerode';
import { EventEmitter } from 'events';
import type { Readable } from 'stream';
import * as fs from 'fs';
import * as path from 'path';
import { dockerClient } from './containerRuntime/dockerClient';
import { persistDebugLog, serializeError } from '../persistDebugLog';
import { errorName } from '../../shared/utils/errorText';
import type { ComposeProjectStatus } from '../../shared/types/composeInventory';

export interface DockerComposeConfig {
  id: string;
  name: string;
  status: ComposeProjectStatus;
  services: DockerServiceInfo[];
  path: string;
}

export interface DockerServiceInfo {
  name: string;
  status: ComposeProjectStatus;
  image: string;
  ports: string[];
  health: 'healthy' | 'unhealthy' | 'starting' | 'unknown';
}

const COMPOSE_FILE_NAMES = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'];

/** Container events in a burst wait this long and share one refresh. */
export const EVENT_REFRESH_DELAY_MS = 500;

/**
 * Container actions that can't change a compose project's services, status or health.
 * Health checks alone send exec_create, exec_start and exec_die every few seconds for each
 * container that has one; refreshing on each of those ran hundreds of file checks a second.
 */
const IGNORED_CONTAINER_ACTIONS = new Set(['attach', 'detach', 'resize', 'top', 'archive-path', 'extract-to-dir', 'export', 'copy']);

/** Whether a Docker event can change the compose configs. Actions can carry detail after ': '. */
export function isComposeRelevantEvent(event: { Type?: string; Action?: string }): boolean {
  if (event.Type !== 'container') return false;
  const action = (event.Action ?? '').split(':')[0].trim();
  return !action.startsWith('exec_') && !IGNORED_CONTAINER_ACTIONS.has(action);
}

/** How often the compose configs are re-read while someone is watching. */
export const WATCH_REFRESH_MS = 30_000;

/**
 * `connected` fires when a client answers its first ping. `disconnected` fires once when a
 * connected client is lost: the engine changed and the new one did not answer, or none is left.
 */
export type DockerServiceEvents = {
  'compose-configs-updated': [configs: DockerComposeConfig[]];
  connected: [];
  disconnected: [];
};

class DockerService extends EventEmitter<DockerServiceEvents> {
  private docker: Docker | null = null;
  private isConnected = false;
  /** Set between startWatching and stopWatching: only then do the event stream and poll run. */
  private watching = false;
  private eventStream: NodeJS.ReadableStream | null = null;
  private configCache: Map<string, DockerComposeConfig> = new Map();
  private refreshInterval: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private eventRefreshTimer: NodeJS.Timeout | null = null;
  private eventBuffer: string = ''; // Buffer for incomplete JSON events
  private initPromise: Promise<boolean> | null = null;

  constructor() {
    super();
    // Deliberately do not open a Docker socket at import/construct time.
  }

  /**
   * Ensure the dockerode client is connected, to the engine the runtime resolves now. Safe to
   * call repeatedly; it pings again only when the shared client changed.
   */
  async ensureReady(): Promise<boolean> {
    await this.initializeDocker();
    return this.isConnected;
  }

  private async getClient(): Promise<Docker | null> {
    await this.ensureReady();
    return this.docker;
  }

  /**
   * Connects to the engine the runtime resolves now. Never rejects. Resolves true when this call
   * (or the one it joined) pinged a new client, so a caller need not ping it again.
   */
  private initializeDocker(): Promise<boolean> {
    this.initPromise ??= this.connect().finally(() => {
      this.initPromise = null;
    });
    return this.initPromise;
  }

  private async connect(): Promise<boolean> {
    const wasConnected = this.isConnected;
    try {
      const client = await dockerClient();
      if (client && client === this.docker && this.isConnected) return false;
      // A new engine (or none here): the old client's stream and timers go with it.
      this.disconnect();
      if (!client) {
        if (wasConnected) this.emit('disconnected');
        return false;
      }
      this.docker = client;
      await this.docker.ping();
      this.isConnected = true;
      persistDebugLog('docker', 'docker service connected');
      if (this.watching) void this.startEventStream();
      this.emit('connected');
      return true;
    } catch (error) {
      persistDebugLog('docker', 'docker service connect failed', serializeError(error));
      this.disconnect();
      if (wasConnected) this.emit('disconnected');
      return false;
    }
  }

  /**
   * Starts the event stream and the 30-second refresh, which push `compose-configs-updated`.
   * They run until stopWatching or destroy. The poll also reconnects after the engine returns.
   */
  startWatching(): void {
    if (this.watching) return;
    this.watching = true;
    persistDebugLog('docker', 'docker watch started');
    this.refreshInterval = setInterval(() => {
      // refreshComposeConfigs catches and logs its own failures.
      void this.refreshComposeConfigs();
    }, WATCH_REFRESH_MS);
    if (this.isConnected) void this.startEventStream();
  }

  /** Stops the event stream and refresh. The client stays connected for the next read. */
  stopWatching(): void {
    if (!this.watching) return;
    this.watching = false;
    persistDebugLog('docker', 'docker watch stopped');
    this.stopWatchWork();
  }

  private stopWatchWork(): void {
    if (this.eventStream) {
      (this.eventStream as Readable).destroy();
      this.eventStream = null;
    }
    if (this.refreshInterval) {
      clearInterval(this.refreshInterval);
      this.refreshInterval = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.eventRefreshTimer) {
      clearTimeout(this.eventRefreshTimer);
      this.eventRefreshTimer = null;
    }
    this.eventBuffer = '';
  }

  private async startEventStream() {
    if (!this.docker || !this.isConnected || !this.watching || this.eventStream) return;
    const docker = this.docker;

    try {
      const stream = await docker.getEvents({
        filters: {
          type: ['container', 'image', 'network', 'volume']
        }
      });
      // Watching stopped, the client changed or another start won while this one waited.
      if (!this.watching || this.docker !== docker || this.eventStream) {
        (stream as Readable).destroy();
        return;
      }
      this.eventStream = stream;

      this.eventStream.on('data', (chunk) => {
        try {
          const data = chunk.toString();
          // Add new data to buffer
          this.eventBuffer += data;
          
          // Safety check: prevent buffer from growing too large
          if (this.eventBuffer.length > 1024 * 1024) { // 1MB limit
            persistDebugLog('docker', 'docker event buffer over 1 MB, cleared');
            this.eventBuffer = '';
            return;
          }
          
          // Process complete events (separated by newlines)
          const lines = this.eventBuffer.split('\n');
          
          // Keep the last line in buffer (it might be incomplete)
          this.eventBuffer = lines.pop() || '';
          
          // Process complete lines
          for (const line of lines) {
            const trimmedLine = line.trim();
            if (trimmedLine === '') continue;
            
            try {
              const event = JSON.parse(trimmedLine);
              this.handleDockerEvent(event);
            } catch (parseError) {
              // Only log if the line looks like it should be valid JSON
              if (trimmedLine.startsWith('{') && trimmedLine.endsWith('}')) {
                // The event's text can name containers, images and labels; only the error's class is logged.
                persistDebugLog('docker', 'docker event unparsable', { error: errorName(parseError) });
              } else {
                // This might be a partial event, which is expected with buffering
                // (Silently skip partial event data)
              }
            }
          }
        } catch (error) {
          persistDebugLog('docker', 'docker event chunk failed', serializeError(error));
        }
      });

      this.eventStream.on('error', (error) => {
        persistDebugLog('docker', 'docker event stream error', serializeError(error));
        this.reconnectEventStream();
      });

      this.eventStream.on('end', () => {
        persistDebugLog('docker', 'docker event stream ended');
        this.reconnectEventStream();
      });
    } catch (error) {
      persistDebugLog('docker', 'docker event stream start failed', serializeError(error));
    }
  }

  private reconnectEventStream(): void {
    // A dropped stream can emit both 'error' and 'end'; schedule one reconnect for both.
    if (this.reconnectTimer) return;
    if (this.eventStream) {
      (this.eventStream as Readable).destroy();
      this.eventStream = null;
    }
    
    // Clear the buffer when reconnecting
    this.eventBuffer = '';

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.isConnected && this.watching) {
        // startEventStream catches and logs its own failures.
        void this.startEventStream();
      }
    }, 5000);
  }

  private handleDockerEvent(event: { Type?: string; Action?: string }) {
    if (!isComposeRelevantEvent(event) || this.eventRefreshTimer) return;
    this.eventRefreshTimer = setTimeout(() => {
      this.eventRefreshTimer = null;
      // refreshComposeConfigs catches and logs its own failures.
      void this.refreshComposeConfigs();
    }, EVENT_REFRESH_DELAY_MS);
  }

  /**
   * Re-read compose projects into the cache. Readers pass `emit: false`, so a read does not
   * push to every subscriber.
   */
  private async refreshComposeConfigs({ emit = true }: { emit?: boolean } = {}) {
    // Through ensureReady, so a refresh after an engine switch reads the new engine.
    const docker = await this.getClient();
    if (!docker || !this.isConnected) return;

    try {
      const containers = await docker.listContainers({ all: true });
      const composeConfigs = new Map<string, DockerComposeConfig>();
      const filesExist = await this.composeFilesExistByPath(containers);

      // Group containers by compose project
      for (const container of containers) {
        const projectName = container.Labels['com.docker.compose.project'];
        const serviceName = container.Labels['com.docker.compose.service'];
        const composePath = container.Labels['com.docker.compose.project.working_dir'];

        if (projectName && serviceName && composePath) {
          // Only add compose configs if the compose files still exist
          if (filesExist.get(composePath)) {
            if (!composeConfigs.has(composePath)) {
              composeConfigs.set(composePath, {
                id: this.generateConfigId(composePath),
                name: projectName,
                status: 'stopped',
                services: [],
                path: composePath,
              });
            }
          } else {
            // Skip this compose path as it no longer has compose files
            // (Silently skip - no need to log every directory without compose files)
            continue;
          }

          const config = composeConfigs.get(composePath)!;
          const serviceInfo: DockerServiceInfo = {
            name: serviceName,
            status: this.mapContainerStatus(container.State),
            image: container.Image,
            ports: this.extractPorts(container.Ports),
            health: this.getContainerHealth(container)
          };

          // Check if this service already exists and replace it if this container is more recent/healthy
          const existingServiceIndex = config.services.findIndex(s => s.name === serviceName);
          if (existingServiceIndex >= 0) {
            // Replace existing service with the new one (prioritize running containers)
            const existingService = config.services[existingServiceIndex];
            if (serviceInfo.status === 'running' && existingService.status !== 'running') {
              config.services[existingServiceIndex] = serviceInfo;
            } else if (serviceInfo.status === existingService.status) {
              // If same status, prefer the one with better health
              if (serviceInfo.health === 'healthy' && existingService.health !== 'healthy') {
                config.services[existingServiceIndex] = serviceInfo;
              }
            }
          } else {
            // Add new service
            config.services.push(serviceInfo);
          }
        }
      }

      // Determine overall status for each compose config
      for (const config of composeConfigs.values()) {
        config.status = this.determineComposeStatus(config.services);
      }

      // Update cache and emit changes
      const configsArray = Array.from(composeConfigs.values());
      this.configCache.clear();
      configsArray.forEach(config => this.configCache.set(config.id, config));

      if (emit) {
        this.emit('compose-configs-updated', configsArray);
      }
    } catch (error) {
      persistDebugLog('docker', 'compose configs refresh failed', serializeError(error));
    }
  }

  /**
   * Whether the project's compose files are still on disk. Uses the files the engine
   * recorded (`-f` included), else Compose's default file names in the working dir.
   */
  private async composeFilesExist(workingDir: string, labels: Record<string, string>): Promise<boolean> {
    const configFiles = labels['com.docker.compose.project.config_files'];
    const candidates = configFiles
      ? configFiles.split(',').map((file) => path.resolve(workingDir, file.trim()))
      : COMPOSE_FILE_NAMES.map((name) => path.join(workingDir, name));
    // Async, so the check runs on libuv's threads: projects often sit under ~/Documents, and a
    // blocking call there can stall the main thread on a macOS permission check.
    const found = await Promise.all(
      candidates.map((file) => fs.promises.access(file).then(() => true, () => false))
    );
    return found.includes(true);
  }

  /** One check per compose working directory, however many of its containers are listed. */
  private async composeFilesExistByPath(
    containers: { Labels: Record<string, string> }[]
  ): Promise<Map<string, boolean>> {
    const labelsByPath = new Map<string, Record<string, string>>();
    for (const container of containers) {
      const composePath = container.Labels['com.docker.compose.project.working_dir'];
      if (composePath && !labelsByPath.has(composePath)) labelsByPath.set(composePath, container.Labels);
    }
    const entries = await Promise.all(
      [...labelsByPath].map(async ([composePath, labels]) => [composePath, await this.composeFilesExist(composePath, labels)] as const)
    );
    return new Map(entries);
  }

  private generateConfigId(path: string): string {
    return Buffer.from(path).toString('base64').replace(/[^a-zA-Z0-9]/g, '');
  }

  private mapContainerStatus(dockerState: string): DockerServiceInfo['status'] {
    switch (dockerState) {
      case 'running':
        return 'running';
      case 'exited':
        return 'stopped';
      case 'created':
        return 'stopped';
      case 'restarting':
        return 'starting';
      default:
        return 'error';
    }
  }

  private extractPorts(ports: Docker.Port[]): string[] {
    if (!ports) return [];
    return ports.map(port => {
      if (port.PublicPort && port.PrivatePort) {
        return `${port.PublicPort}:${port.PrivatePort}`;
      }
      return `${port.PrivatePort}`;
    });
  }

  private getContainerHealth(container: Docker.ContainerInfo): DockerServiceInfo['health'] {
    const health = container.Status;
    // 'unhealthy' contains 'healthy', so it has to be checked first.
    if (health?.includes('unhealthy')) return 'unhealthy';
    if (health?.includes('healthy')) return 'healthy';
    if (health?.includes('starting')) return 'starting';
    return 'unknown';
  }

  private determineComposeStatus(services: DockerServiceInfo[]): DockerComposeConfig['status'] {
    if (services.length === 0) return 'stopped';
    
    const runningServices = services.filter(s => s.status === 'running');
    const errorServices = services.filter(s => s.status === 'error');
    const startingServices = services.filter(s => s.status === 'starting');

    if (errorServices.length > 0) return 'error';
    if (startingServices.length > 0) return 'starting';
    if (runningServices.length === services.length) return 'running';
    return 'stopped';
  }

  // Public API methods
  async isDockerRunning(): Promise<boolean> {
    try {
      const pinged = await this.initializeDocker();
      const client = this.docker;
      if (!client || !this.isConnected) return false;
      // A client that just connected answered a ping in initializeDocker.
      if (pinged) return true;
      await client.ping();
      return true;
    } catch {
      return false;
    }
  }

  async getComposeConfigs(): Promise<DockerComposeConfig[]> {
    await this.ensureReady();
    if (!this.isConnected) {
      return [];
    }
    
    await this.refreshComposeConfigs({ emit: false });
    return Array.from(this.configCache.values());
  }

  /** Drops the client and its event stream. The watch poll keeps running, to reconnect. */
  private disconnect() {
    if (this.eventStream) {
      (this.eventStream as Readable).destroy();
      this.eventStream = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.eventRefreshTimer) {
      clearTimeout(this.eventRefreshTimer);
      this.eventRefreshTimer = null;
    }
    this.isConnected = false;
    this.docker = null;
    this.eventBuffer = '';
  }

  destroy() {
    this.watching = false;
    this.stopWatchWork();
    this.disconnect();
    this.removeAllListeners();
  }
}

export const dockerService = new DockerService(); 