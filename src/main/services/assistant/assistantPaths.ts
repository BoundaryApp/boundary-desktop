import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app } from 'electron';
import { BOUNDARY_ASSISTANT_OVERLAY_FILENAME } from '../../../shared/assistantStackConstants';
import { expandHome } from '../../expandHome';
import { persistDebugLog } from '../../persistDebugLog';
import { readEnvFile } from './stackEnv';
import { hermesDataPath, hermesProfileConfigRel, profileDirRel } from './hermes/hermesProfilePaths';
import { APP_NAME } from '../../../shared/buildIdentity';
import { errorText } from '../../../shared/utils/errorText';
import { isRecord } from '../../../shared/utils/isRecord';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

/**
 * Locate the Boundary compose overlay shipped with the app.
 */
export function resolveBoundaryOverlayPath(): string {
  const candidates: string[] = [];

  if (typeof process.resourcesPath === 'string' && process.resourcesPath) {
    candidates.push(
      path.join(process.resourcesPath, 'assistant', BOUNDARY_ASSISTANT_OVERLAY_FILENAME)
    );
  }

  try {
    candidates.push(
      path.join(app.getAppPath(), 'resources', 'assistant', BOUNDARY_ASSISTANT_OVERLAY_FILENAME)
    );
  } catch {
    // ignore
  }

  candidates.push(
    path.join(process.cwd(), 'resources', 'assistant', BOUNDARY_ASSISTANT_OVERLAY_FILENAME)
  );
  candidates.push(
    path.resolve(moduleDir, '../../../../resources/assistant', BOUNDARY_ASSISTANT_OVERLAY_FILENAME)
  );
  candidates.push(
    path.resolve(moduleDir, '../../../resources/assistant', BOUNDARY_ASSISTANT_OVERLAY_FILENAME)
  );

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    `${APP_NAME} assistant compose overlay not found (${BOUNDARY_ASSISTANT_OVERLAY_FILENAME}).`
  );
}

/** Boundary-managed assistant-stack directory under Electron userData. */
export function resolveAssistantStackHome(): string {
  return path.join(app.getPath('userData'), 'assistant-stack');
}

/**
 * Compose project cwd: pinned sovereign-agent-stack tree under userData.
 */
export function resolveAssistantProjectRoot(): string {
  return path.join(resolveAssistantStackHome(), 'project');
}

/**
 * Repo `data/` tree — Hermes agent state (`data/hermes`) and Boundary's
 * unified compose bind when ASSISTANT_DATA_ROOT is unset.
 * User-authored projects/voice/memory live under
 * {@link resolveAssistantUserContentRoot}.
 */
export function resolveAssistantDataRoot(projectRoot?: string): string {
  return path.join(projectRoot ?? resolveAssistantProjectRoot(), 'data');
}

function readAssistantEnvFile(projectRoot: string): Record<string, string> {
  return readEnvFile(path.join(projectRoot, '.env'));
}

function expandAssistantEnvPath(raw: string, projectRoot: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) {
    return resolveAssistantDataRoot(projectRoot);
  }
  const expanded = expandHome(trimmed);
  if (path.isAbsolute(expanded)) {
    return path.resolve(expanded);
  }
  return path.resolve(projectRoot, expanded);
}

/**
 * User-authored content root (`projects/`, `voice/`, `memory/`, LightRAG
 * inputs). Honors `ASSISTANT_DATA_ROOT` from `{projectRoot}/.env` — the
 * assistant data-dir convention (`~/AssistantData`). Falls back to
 * `{projectRoot}/data` when unset or empty.
 *
 * Hermes state stays at {@link resolveAssistantDataRoot} (`./data/hermes`)
 * even when this root is relocated.
 */
export function resolveAssistantUserContentRoot(projectRoot?: string): string {
  const root = projectRoot ?? resolveAssistantProjectRoot();
  const raw = readAssistantEnvFile(root).ASSISTANT_DATA_ROOT;
  if (!raw?.trim()) {
    return resolveAssistantDataRoot(root);
  }
  return expandAssistantEnvPath(raw, root);
}

export function resolveAssistantWorkspaceRoot(): string {
  return path.join(resolveAssistantStackHome(), 'workspace');
}

export function resolveProvisionMarkerPath(): string {
  return path.join(resolveAssistantStackHome(), '.provision.json');
}

/**
 * Add-on folders the core Hermes bootstraps bind-mount from `ASSISTANT_DATA_ROOT` (stack
 * v0.3.13; `addons/caldav` from v0.3.15; `addons/vikunja` from v0.3.21; `addons/email-alias` from
 * v0.3.24), whether or not the add-on is on. A missing bind source fails `up` on Podman, and the
 * stack creates them only from `scripts/addon-dirs.sh` and the add-ons' `ensure` commands, which
 * Boundary doesn't run. Mode 0700, as `addon-dirs.sh` makes them, since `secrets/` holds API keys
 * and passwords.
 */
const ADDON_MOUNT_SOURCES = [
  'addons/twenty/instances',
  'addons/twenty/secrets',
  'addons/actual/instances',
  'addons/actual/secrets',
  'addons/caldav/instances',
  'addons/caldav/secrets',
  'addons/vikunja/instances',
  'addons/vikunja/secrets',
  'addons/email-alias/instances',
  'addons/email-alias/secrets',
  'addons/email/config',
  'addons/email/instances',
  'addons/email/secrets',
] as const;

export async function ensureAddonMountSources(contentRoot: string): Promise<void> {
  for (const sub of ADDON_MOUNT_SOURCES) {
    await fs.promises.mkdir(path.join(contentRoot, sub), { recursive: true, mode: 0o700 });
  }
}

export async function ensureAssistantDataDirs(dataRoot: string): Promise<void> {
  const subdirs = [
    'hermes',
    'hermes/memories',
    'projects',
    'voice',
    'memory',
    'rag_storage',
    'inputs',
    'neo4j/data',
    'neo4j/logs',
    'gptr/outputs',
    'n8n',
    'opencode/config',
    'opencode/data',
  ];
  await fs.promises.mkdir(dataRoot, { recursive: true });
  for (const sub of subdirs) {
    await fs.promises.mkdir(path.join(dataRoot, sub), { recursive: true });
  }
}

export async function ensureAssistantWorkspaceDir(workspaceRoot: string): Promise<void> {
  await fs.promises.mkdir(workspaceRoot, { recursive: true });
}

const MINIMAL_OPENCODE_CONFIG = `{
  "$schema": "https://opencode.ai/config.json",
  "model": "local/your-chat-model",
  "mcp": {
    "searxng": {
      "type": "remote",
      "url": "http://mcp-searxng:3000/mcp",
      "enabled": true,
      "timeout": 10000
    },
    "gptr": {
      "type": "remote",
      "url": "http://gptr-mcp:8000/mcp",
      "enabled": true,
      "timeout": 300000
    }
  },
  "provider": {
    "local": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Local OpenAI-compatible",
      "options": {
        "baseURL": "http://host.docker.internal:1234/v1"
      },
      "models": {
        "your-chat-model": {
          "name": "Local chat model"
        }
      }
    }
  },
  "disabled_providers": ["openai", "anthropic", "google"]
}
`;

const GPTR_SSE_URL = 'http://gptr-mcp:8000/sse';
const GPTR_HTTP_URL = 'http://gptr-mcp:8000/mcp';

/**
 * OpenCode 2.x (stack v0.3.23) has no SSE client for MCP and drops a `"type": "sse"` entry
 * without an error; `gptr-mcp` serves streamable HTTP at `/mcp` from the same release. When
 * the checkout's template has the `/mcp` entry, an SSE entry for gptr-mcp moves to it, the way
 * the stack's `ensure_opencode_local_config` (scripts/lib/local-files.sh) moves the checkout's
 * own file. A v0.3.22 template still has `/sse`, and its gptr-mcp serves nothing at `/mcp`, so
 * the file is left alone there. Other entries are never touched.
 *
 * Returns the rewritten file, or null when nothing changes.
 */
export function migrateOpenCodeGptrEntry(configText: string, templateText: string): string | null {
  let config: unknown;
  let template: unknown;
  try {
    config = JSON.parse(configText);
    template = JSON.parse(templateText);
  } catch {
    return null;
  }
  const gptrOf = (doc: unknown): Record<string, unknown> | null => {
    const mcp = doc && typeof doc === 'object' ? (doc as { mcp?: unknown }).mcp : null;
    const gptr = mcp && typeof mcp === 'object' ? (mcp as { gptr?: unknown }).gptr : null;
    return isRecord(gptr) ? gptr : null;
  };
  const wanted = gptrOf(template);
  if (wanted?.type !== 'remote' || wanted.url !== GPTR_HTTP_URL) return null;
  const current = gptrOf(config);
  if (current?.type !== 'sse' || current.url !== GPTR_SSE_URL) return null;
  current.type = 'remote';
  current.url = GPTR_HTTP_URL;
  return `${JSON.stringify(config, null, 2)}\n`;
}

/**
 * OpenCode requires opencode.local.json (gitignored upstream). Prefer the
 * project file when present; otherwise write a Boundary-managed stub under data.
 * The checkout's own file is migrated by the stack's setup.sh; Boundary's stub is
 * migrated here (migrateOpenCodeGptrEntry).
 */
export async function ensureOpenCodeConfigFile(
  assistantRoot: string,
  dataRoot: string
): Promise<string> {
  const checkoutLocal = path.join(assistantRoot, 'opencode', 'opencode.local.json');
  if (fs.existsSync(checkoutLocal)) {
    return checkoutLocal;
  }

  const checkoutTemplate = path.join(assistantRoot, 'opencode', 'opencode.json');
  const boundaryConfig = path.join(dataRoot, 'opencode', 'opencode.local.json');
  await fs.promises.mkdir(path.dirname(boundaryConfig), { recursive: true });

  if (!fs.existsSync(boundaryConfig)) {
    if (fs.existsSync(checkoutTemplate)) {
      await fs.promises.copyFile(checkoutTemplate, boundaryConfig);
    } else {
      await fs.promises.writeFile(boundaryConfig, MINIMAL_OPENCODE_CONFIG, 'utf8');
    }
  } else if (fs.existsSync(checkoutTemplate)) {
    const migrated = migrateOpenCodeGptrEntry(
      await fs.promises.readFile(boundaryConfig, 'utf8'),
      await fs.promises.readFile(checkoutTemplate, 'utf8')
    );
    if (migrated !== null) await fs.promises.writeFile(boundaryConfig, migrated, 'utf8');
  }

  return boundaryConfig;
}

const HERMES_GATEWAY_PROFILES = ['api-server', 'browser'] as const;

/**
 * Errors seen right after a container that mounted the stub exits (`hermes setup` leaves
 * `profiles/<name>/memories` as a mount point), while Docker Desktop releases it.
 * Node's own `maxRetries` doesn't cover EACCES.
 */
const TRANSIENT_RM_CODES = new Set(['EACCES', 'EPERM', 'EBUSY', 'ENOTEMPTY']);
const PROFILE_RM_ATTEMPTS = 5;

async function rmWithRetry(target: string, retryDelayMs: number): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await fs.promises.rm(target, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (!TRANSIENT_RM_CODES.has(code) || attempt >= PROFILE_RM_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt));
    }
  }
}

/**
 * Hermes bootstrap assumes each listed profile has a config.yaml (cloned from
 * default). Stub dirs without config.yaml make `hermes profile list` report the
 * profile, bootstrap skips clone, then set_yaml_list exits 1.
 *
 * A stub that still can't be removed after retries is logged and left in place rather
 * than failing start-up here; the next start tries again.
 */
export async function removeIncompleteHermesProfiles(
  dataRoot: string,
  options: { retryDelayMs?: number } = {}
): Promise<string[]> {
  const removed: string[] = [];
  for (const profile of HERMES_GATEWAY_PROFILES) {
    const profileDir = hermesDataPath(dataRoot, profileDirRel(profile));
    const profileConfig = hermesDataPath(dataRoot, hermesProfileConfigRel(profile));
    if (fs.existsSync(profileDir) && !fs.existsSync(profileConfig)) {
      try {
        await rmWithRetry(profileDir, options.retryDelayMs ?? 250);
        removed.push(profile);
      } catch (error) {
        persistDebugLog('assistant-stack', 'could not remove incomplete Hermes profile', {
          profileDir,
          code: (error as NodeJS.ErrnoException).code,
          error: errorText(error),
        });
      }
    }
  }
  return removed;
}

export function hermesConfigExists(dataRoot: string): boolean {
  return fs.existsSync(hermesDataPath(dataRoot, hermesProfileConfigRel('')));
}
