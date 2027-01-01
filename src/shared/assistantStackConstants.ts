import { APP_NAME, INSTANCE_NAME } from './buildIdentity';
import type { StartMilestone } from './startupTiming';
import type { AssistantStackPorts } from './types/assistantStack';

/** Compose project name Boundary always manages (never the developer's default project). */
export const BOUNDARY_ASSISTANT_PROJECT_NAME = `${INSTANCE_NAME}-assistant`;

/**
 * Profiles Boundary brings up on every ensure/stop (not ollama/calendar/signal/searxng-prod).
 * `rag` (LightRAG and Neo4j) is off unless the user turns it on: compose calls then add
 * {@link LIGHTRAG_COMPOSE_PROFILE}. `db` is the shared Postgres plus SQL MCP for Hermes (stack
 * docs/database.md). `research` is gptr-mcp, which Hermes registers as GPT Researcher tools when
 * GPTR_MCP_ENABLED is 1 (stack docs/gpt-researcher.md), and, through Boundary's compose overlay,
 * the GPT Researcher API. `automation` (n8n) comes from the n8n add-on's own profile while it is
 * installed. `search-gate` paces web searches; it goes with {@link BOUNDARY_WEB_SEARCH_URL}.
 */
export const BOUNDARY_ASSISTANT_COMPOSE_PROFILES = [
  'core',
  'coding',
  'db',
  'research',
  'search-gate',
] as const;

/**
 * LightRAG's profile. It holds lightrag, its MCP sidecar and Neo4j, its graph store; nothing
 * outside it needs them (n8n's `depends_on` on lightrag and neo4j is `required: false`).
 */
export const LIGHTRAG_COMPOSE_PROFILE = 'rag';

/** The `rag` profile's services, sidecar first so `rm` stops it before what it calls. */
export const LIGHTRAG_COMPOSE_SERVICES = ['lightrag-mcp', 'lightrag', 'neo4j'] as const;

/** The one profile first-run `hermes setup` runs under (`compose run`); it needs only Hermes. */
export const HERMES_SETUP_COMPOSE_PROFILE = 'core';

export const BOUNDARY_ASSISTANT_BASE_COMPOSE_FILE = 'docker-compose.yml';

export const BOUNDARY_ASSISTANT_OVERLAY_FILENAME = 'docker-compose.boundary.yml';

/** Public agent stack Boundary provisions for end users (not a sibling checkout). */
const SOVEREIGN_AGENT_STACK_REPO = 'kaxline/sovereign-agent-stack';

/**
 * Pinned git ref for the archive Boundary downloads: the commit a release tag points at,
 * so a moved tag can't change what installs get. Read the stack's CHANGELOG.md before
 * bumping; a minor version can add services, required keys, host requirements or mounts.
 */
export const SOVEREIGN_AGENT_STACK_VERSION = 'v0.3.26';
export const SOVEREIGN_AGENT_STACK_REF = '0ac1ae8ac3a9b0175211030e6512816b79708bf1';

/**
 * SHA-256 of the GitHub zip for SOVEREIGN_AGENT_STACK_REF; a download that doesn't match is
 * refused. Bump it with the ref:
 *   curl -sL https://github.com/kaxline/sovereign-agent-stack/archive/<ref>.zip | shasum -a 256
 */
export const SOVEREIGN_AGENT_STACK_ARCHIVE_SHA256 =
  '70c819f8e9292e3f670ee74b212372a730e12cfb9b5a57d697af324db48a19fd';

/**
 * SHA-256 of the release tarball for SOVEREIGN_AGENT_STACK_VERSION
 * (`sovereign-agent-stack-<version>.tar.gz`, a GitHub release asset), which a stack host reached
 * over SSH installs from. Bump it with the version, from the release's `.sha256` asset.
 */
export const SOVEREIGN_AGENT_STACK_RELEASE_SHA256 =
  '0f14355511114c1a215fc694418003ac55147d31640ae9aec0ac51414358bbf1';

/**
 * Second-copy settings from the stack's docs/extending.md, passed in the compose
 * environment: every container_name gets the prefix, built images get their own tags.
 */
export const BOUNDARY_ASSISTANT_CONTAINER_PREFIX = `${INSTANCE_NAME}-`;
export const BOUNDARY_ASSISTANT_IMAGE_PREFIX = `${INSTANCE_NAME}-assistant`;

/**
 * Where Hermes runs shell, file and execute_code tools in Boundary's stack. `ssh` (upstream's
 * default, compose/hermes/terminal-ssh.yml) runs them in the hermes-worker container, which
 * holds no secrets and can't read data/hermes. Boundary always runs it.
 */
export const BOUNDARY_HERMES_TERMINAL_BACKEND = 'ssh';

/** Where `ASSISTANT_DATA_ROOT/projects` is mounted in the hermes containers. */
export const PROJECTS_CONTAINER_ROOT = '/opt/projects';

/**
 * Where the stack's search clients (mcp-searxng, GPT Researcher, gptr-mcp) send web searches.
 * The `search-gate` service sends each query to one SearXNG engine at a time and caches results
 * (stack docs/searxng.md). It runs only with the `search-gate` profile, which Boundary always
 * passes alongside this URL.
 */
export const BOUNDARY_WEB_SEARCH_URL = 'http://search-gate:8080';

export const SOVEREIGN_AGENT_STACK_GITHUB_URL = `https://github.com/${SOVEREIGN_AGENT_STACK_REPO}`;

export function sovereignAgentStackArchiveUrl(
  ref: string = SOVEREIGN_AGENT_STACK_REF
): string {
  return `https://github.com/${SOVEREIGN_AGENT_STACK_REPO}/archive/${encodeURIComponent(ref)}.zip`;
}

/** The release tarball's name, which is also its top-level folder: `sovereign-agent-stack-v0.3.18`. */
export function sovereignAgentStackReleaseName(version: string = SOVEREIGN_AGENT_STACK_VERSION): string {
  return `sovereign-agent-stack-${version}`;
}

/** Where a release's tarball is published, as the stack's `install.sh` downloads it. */
export function sovereignAgentStackReleaseUrl(version: string = SOVEREIGN_AGENT_STACK_VERSION): string {
  const v = encodeURIComponent(version);
  return `https://github.com/${SOVEREIGN_AGENT_STACK_REPO}/releases/download/${v}/${sovereignAgentStackReleaseName(version)}.tar.gz`;
}

/** Non-interactive setup.sh workspace defaults for Boundary-managed installs. */
export const BOUNDARY_SETUP_WORKSPACE = 'boundary-kb';
export const BOUNDARY_SETUP_WEBUI_TITLE = `${APP_NAME} Knowledge Base`;

/** Added to default ports when those are already bound (dual-stack with a developer stack). */
export const BOUNDARY_ASSISTANT_PORT_OFFSET = 10_000;

/**
 * Offsets tried in order when the defaults are taken or skipped. The last one keeps every port
 * below macOS's ephemeral range (49152), where outgoing connections could take them.
 */
export const BOUNDARY_ASSISTANT_PORT_OFFSETS = [BOUNDARY_ASSISTANT_PORT_OFFSET, 20_000, 30_000] as const;

export const DEFAULT_ASSISTANT_STACK_PORTS: AssistantStackPorts = {
  gateway: 8642,
  apiServer: 8643,
  dashboard: 9119,
  webui: 8787,
  searxng: 8080,
  lightrag: 9621,
  neo4jHttp: 7474,
  neo4jBolt: 7687,
  opencode: 4096,
  gptResearcher: 8000,
  n8n: 5678,
  llmProxyAdmin: 4001,
  detector: 8790,
};

/** Host publish ports for a given isolation mode (all keys, never a partial mix). */
export function portsForIsolationMode(
  isolationMode: import('./types/assistantStack').AssistantStackIsolationMode,
  portOffset: number = BOUNDARY_ASSISTANT_PORT_OFFSET
): AssistantStackPorts {
  const offset = isolationMode === 'offset-ports' ? portOffset : 0;
  return Object.fromEntries(
    Object.entries(DEFAULT_ASSISTANT_STACK_PORTS).map(([key, port]) => [key, port + offset])
  ) as AssistantStackPorts;
}

/** One container of the stack, with everything Boundary keys on its id. */
export interface BoundaryContainerEntry {
  /** Boundary's id. The name on the runtime carries this build's prefix; see {@link runtimeContainerName}. */
  id: string;
  /** The service name in the stack's base compose file. */
  composeService: string;
  /** The container's name on its service card. */
  title: string;
  /**
   * Fragments of image refs in Compose pull events. The longest fragment that matches, across all
   * containers, decides which card the event lands on.
   */
  pullHints: readonly string[];
  /** Fragments of `docker images` lines that mean this container's image is already local. */
  localImageHints: readonly string[];
  /**
   * The milestone by which the container is typically up, for one this Mac hasn't timed: the stack's
   * compose file makes Hermes wait for the tools' health checks. Left out, the estimate is `stackUp`.
   */
  startMilestone?: StartMilestone;
}

/** The stack's containers in card order. Add a container here and nowhere else. */
export const BOUNDARY_CONTAINERS = [
  {
    id: 'boundary-hermes',
    composeService: 'hermes',
    title: 'Hermes API',
    pullHints: ['nousresearch/hermes', 'hermes-agent'],
    localImageHints: ['nousresearch/hermes-agent', 'hermes-agent'],
    startMilestone: 'hermesStarted',
  },
  {
    id: 'boundary-hermes-webui',
    composeService: 'hermes-webui',
    title: 'Hermes WebUI',
    pullHints: ['hermes-webui', 'nesquena/hermes-webui'],
    localImageHints: ['nesquena/hermes-webui', 'hermes-webui'],
  },
  {
    id: 'boundary-searxng',
    composeService: 'searxng',
    title: 'SearXNG',
    pullHints: ['searxng/searxng', 'searxng'],
    localImageHints: ['searxng/searxng', 'searxng'],
    startMilestone: 'apiBootstrapDone',
  },
  {
    id: 'boundary-lightrag',
    composeService: 'lightrag',
    title: 'LightRAG',
    pullHints: ['lightrag'],
    localImageHints: ['assistant-lightrag', 'lightrag'],
    startMilestone: 'browserBootstrapDone',
  },
  {
    id: 'boundary-lightrag-neo4j',
    composeService: 'neo4j',
    title: 'Neo4j',
    pullHints: ['neo4j'],
    localImageHints: ['neo4j'],
    startMilestone: 'apiBootstrapDone',
  },
  {
    id: 'boundary-gpt-researcher',
    composeService: 'gpt-researcher',
    title: 'GPT Researcher',
    pullHints: ['gpt-researcher', 'gptresearcher'],
    localImageHints: ['gptresearcher/gpt-researcher', 'gpt-researcher'],
    startMilestone: 'browserBootstrapDone',
  },
  {
    id: 'boundary-gptr-mcp',
    composeService: 'gptr-mcp',
    title: 'GPT Researcher tools',
    pullHints: ['assistant-gptr-mcp', 'gptr-mcp'],
    localImageHints: ['assistant-gptr-mcp', 'gptr-mcp'],
    startMilestone: 'browserBootstrapDone',
  },
  {
    id: 'boundary-n8n',
    composeService: 'n8n',
    title: 'n8n',
    pullHints: ['n8nio/n8n'],
    localImageHints: ['n8nio/n8n'],
    startMilestone: 'browserBootstrapDone',
  },
  {
    id: 'boundary-opencode',
    composeService: 'opencode',
    title: 'OpenCode',
    // The OpenCode MCP hints are longer, so they win over these, which they contain.
    pullHints: ['assistant-opencode', 'opencode'],
    localImageHints: ['assistant-opencode', 'opencode'],
    startMilestone: 'browserBootstrapDone',
  },
  {
    id: 'boundary-opencode-mcp',
    composeService: 'opencode-mcp',
    title: 'OpenCode MCP',
    pullHints: ['assistant-opencode-mcp', 'opencode-mcp'],
    localImageHints: ['boundary-assistant-opencode-mcp', 'opencode-mcp'],
    startMilestone: 'browserBootstrapDone',
  },
  {
    id: 'boundary-llm-proxy',
    composeService: 'llm-proxy',
    title: 'Model proxy',
    pullHints: ['assistant-llm-proxy', 'llm-proxy'],
    localImageHints: ['boundary-assistant-llm-proxy', 'llm-proxy'],
    startMilestone: 'apiBootstrapDone',
  },
  {
    id: 'boundary-hermes-worker',
    composeService: 'hermes-worker',
    title: 'Tool worker',
    pullHints: ['assistant-hermes-worker', 'hermes-worker'],
    localImageHints: ['boundary-assistant-hermes-worker', 'hermes-worker'],
    startMilestone: 'browserBootstrapDone',
  },
  {
    id: 'boundary-postgres-db',
    composeService: 'postgres-db',
    title: 'Shared database',
    // Twenty's twenty-db runs postgres:16, so match the shared database's major version only.
    pullHints: ['postgres:18'],
    localImageHints: ['postgres:18'],
    startMilestone: 'apiBootstrapDone',
  },
  {
    id: 'boundary-sql-mcp-ro',
    composeService: 'sql-mcp-ro',
    title: 'SQL tools (read-only)',
    // Both SQL sidecars run one image; pull progress lands on the read-only one.
    pullHints: ['postgres-mcp'],
    localImageHints: ['crystaldba/postgres-mcp'],
    startMilestone: 'browserBootstrapDone',
  },
  {
    id: 'boundary-sql-mcp-rw',
    composeService: 'sql-mcp-rw',
    title: 'SQL tools (read-write)',
    pullHints: [],
    localImageHints: ['crystaldba/postgres-mcp'],
    startMilestone: 'browserBootstrapDone',
  },
] as const satisfies readonly BoundaryContainerEntry[];

export type BoundaryContainerId = (typeof BOUNDARY_CONTAINERS)[number]['id'];

/**
 * Boundary's ids for its containers. The names on the runtime carry this build's prefix: convert
 * with {@link runtimeContainerName} and {@link containerIdFromRuntimeName}.
 */
export const BOUNDARY_ASSISTANT_CONTAINER_NAMES: readonly BoundaryContainerId[] = BOUNDARY_CONTAINERS.map(
  (container) => container.id
);

/** The catalog entry for a container id, or undefined for a name outside the stack. */
export function boundaryContainer(id: string): BoundaryContainerEntry | undefined {
  return BOUNDARY_CONTAINERS.find((container) => container.id === id);
}

const CONTAINER_ID_PREFIX = 'boundary-';

export function runtimeContainerName(id: string): string {
  return `${BOUNDARY_ASSISTANT_CONTAINER_PREFIX}${id.slice(CONTAINER_ID_PREFIX.length)}`;
}

export function containerIdFromRuntimeName(name: string): string {
  return name.startsWith(BOUNDARY_ASSISTANT_CONTAINER_PREFIX)
    ? `${CONTAINER_ID_PREFIX}${name.slice(BOUNDARY_ASSISTANT_CONTAINER_PREFIX.length)}`
    : name;
}

export const HERMES_CONFIG_PROFILES = ['', 'api-server', 'browser'] as const;

export const ASSISTANT_STACK_UP_TIMEOUT_MS = 600_000;
/** For each of `build` and `up` on a first install or pin change, which build and pull every image. */
export const ASSISTANT_STACK_BUILD_UP_TIMEOUT_MS = 1_800_000;
export const ASSISTANT_STACK_HEALTH_TIMEOUT_MS = 300_000;
/**
 * How long a new hermes container may take to serve: the window its healthcheck gives it, a 180 s
 * start period (the stack's docker-compose.yml) and then 36 tries 5 s apart (docker-compose.boundary.yml).
 */
export const ASSISTANT_STACK_HERMES_BOOT_TIMEOUT_MS = 360_000;
export const ASSISTANT_STACK_HEALTH_INTERVAL_MS = 2_000;
/** How long dev:local-stack waits for a `make up` that is still starting (bootstraps are slow). */
export const LIVE_LOCAL_STACK_START_TIMEOUT_MS = 900_000;
export const ASSISTANT_STACK_DOWN_TIMEOUT_MS = 120_000;

/** CLI argv fragments: `--profile core --profile rag …` */
export function buildComposeProfileArgs(
  profiles: readonly string[] = BOUNDARY_ASSISTANT_COMPOSE_PROFILES
): string[] {
  return profiles.flatMap((profile) => ['--profile', profile]);
}

/**
 * The stack's cap on client context (`compose/hermes/client_context.py` MAX_CONTEXT_CHARS):
 * longer context is refused, so a writing voice or room context has to fit under it.
 */
export const CLIENT_CONTEXT_MAX_CHARS = 16_000;
