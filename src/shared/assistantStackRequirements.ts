/**
 * Host requirements for running the assistant container stack
 * (core + automation + coding + db, plus rag while LightRAG is on) with a remote
 * OpenAI-compatible LLM. The figures leave room for LightRAG and Neo4j, which the user can
 * turn on from Services.
 *
 * Memory ballpark from compose limits / tuning, excluding local LLM cost:
 *   hermes 3G + hermes-webui ~0.5G + searxng/mcp ~0.5G + neo4j ~1.5–2G +
 *   lightrag ~0.5–1.5G + n8n/postgres ~1G + gptr ~0.5G + opencode ~0.5G +
 *   shared postgres + SQL MCP ~0.5G
 *   ≈ 9–12 GB containers with every optional service on → 16 GB recommended.
 *   The default stack (no LightRAG, Neo4j or n8n) used about 2.3 GB idle in 2026-11, so the
 *   setup check warns below this but lets setup continue.
 *
 * Disk is images + volumes for the full UI stack (no Ollama model pulls).
 */
export const ASSISTANT_STACK_REQUIREMENTS = {
  /** Total host RAM in bytes (stack only; LLM is remote) */
  minTotalMemoryBytes: 16 * 1024 * 1024 * 1024,
  /** Logical CPU cores */
  minCpuCores: 4,
  /** Free disk space in bytes (images + volumes for core+rag+automation+coding+db) */
  minFreeDiskBytes: 25 * 1024 * 1024 * 1024,
  /**
   * Oldest Compose whose `--progress json` events carry `current`, `total` and `percent`
   * (docker/compose#12000), which the start-up progress cards read. Boundary bundles 2.38.2.
   */
  minComposeVersion: '2.29.1',
  /**
   * Oldest Docker Engine that runs the stack's `start_interval` health checks (API 1.44). The
   * stack names it in its changelog (v0.3.8). Compose refuses an older one, so nothing starts.
   */
  minDockerEngineVersion: '25.0.0',
} as const;

/**
 * Running container names that indicate the Boundary-managed assistant stack is up.
 * Matches Boundary's compose overlay (`boundary-*`), not the developer checkout names.
 */
export const ASSISTANT_STACK_RUNNING_CONTAINERS = [
  'boundary-hermes',
  'boundary-hermes-webui',
] as const;

/**
 * Running container names for a local assistant checkout (BOUNDARY_ASSISTANT_ROOT or the
 * stored root override): its own compose names, without Boundary's overlay prefix.
 */
export const LOCAL_ASSISTANT_STACK_RUNNING_CONTAINERS = ['hermes', 'hermes-webui'] as const;

/** Auto-advance delay when the assistant stack is already running. */
export const ASSISTANT_STACK_ALREADY_RUNNING_ADVANCE_MS = 3000;
