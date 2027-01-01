import type { StackFiles } from '../stackHost/types';
import { rewriteLlmUrlForContainer } from './rewriteLlmUrlForContainer';
import { LLM_PROXY_CLIENT_BASE_URL, LLM_PROXY_PLACEHOLDER_KEY } from './llmProxyAdmin';
import type { ProjectEnv } from './projectEnv';
import { parseEnv, removeEnvLines, writeStackEnvValues } from './stackEnv';
import { isRecord, recordOf } from '../../../shared/utils/isRecord';

/** OpenCode's config in the stack folder, mounted at `/etc/opencode/opencode.json`. */
export const OPENCODE_CONFIG_REL = 'opencode/opencode.local.json';

export interface LlmConnectionForProject {
  endpointUrl: string;
  apiKey: string;
  modelId: string;
}

/**
 * .env keys earlier Boundary versions wrote that the stack no longer reads: GPT Researcher
 * now reaches the model through llm-proxy with a placeholder. OPENAI_API_KEY held a copy of
 * the real key, so it is removed rather than left stale.
 */
const RETIRED_ENV_KEYS = [
  'OPENAI_BASE_URL',
  'OPENAI_API_KEY',
  'FAST_LLM',
  'SMART_LLM',
  'STRATEGIC_LLM',
] as const;

/** .env keys llm-proxy reads its upstream keys from when its container is created. */
const PROXY_KEY_ENV_KEYS = ['LLM_BINDING_API_KEY', 'LIGHTRAG_LLM_BINDING_API_KEY'] as const;

/**
 * Blank the upstream keys in the project .env. Boundary gives the key to llm-proxy through
 * its admin API instead, so it stays in memory. Returns whether anything changed, which
 * means a running proxy container still has the old key in its environment.
 */
export async function clearLlmKeysFromProjectEnv(files: StackFiles, env: ProjectEnv): Promise<boolean> {
  const before = await files.readText('stack', '.env');
  if (before === null) return false;
  const current = parseEnv(before);
  const set = PROXY_KEY_ENV_KEYS.filter((key) => current[key]?.trim());
  if (set.length === 0) return false;
  await env.set(Object.fromEntries(set.map((key) => [key, ''])));
  return true;
}

/**
 * Write Boundary's verified LLM connection into the project .env, which llm-proxy reads
 * when its container is created, and point OpenCode at the proxy. The `LLM_*` and
 * `LIGHTRAG_LLM_*` keys go through `env`. Hermes profiles are written by
 * hermesConfigApply.ts; the live proxy gets the key through its admin API.
 *
 * The key itself goes to .env only for a local stack checkout, where Boundary doesn't
 * drive the proxy. A Boundary-managed stack gets blank key lines.
 *
 * `openCodeConfigChanged` says whether OpenCode's config was written; a running OpenCode then
 * needs `refreshOpenCodeConfig`.
 */
export async function applyLlmConnectionToProjectFiles(
  files: StackFiles,
  env: ProjectEnv,
  llm: LlmConnectionForProject,
  options: { localStack?: boolean } = {}
): Promise<{ openCodeConfigChanged: boolean }> {
  const envKey = options.localStack ? llm.apiKey : '';
  const baseUrl = rewriteLlmUrlForContainer(llm.endpointUrl);
  if (await files.exists('stack', '.env')) {
    const values = {
      LLM_BINDING: 'openai',
      LLM_MODEL: llm.modelId,
      LLM_BINDING_HOST: baseUrl,
      LLM_BINDING_API_KEY: envKey,
      LIGHTRAG_LLM_BINDING: 'openai',
      LIGHTRAG_LLM_MODEL: llm.modelId,
      LIGHTRAG_LLM_BINDING_HOST: baseUrl,
      LIGHTRAG_LLM_BINDING_API_KEY: envKey,
    };
    if (options.localStack) {
      // The developer's own .env, with the real key, which stays off env.sh's command line.
      await writeStackEnvValues(files, 'stack', '.env', values);
    } else {
      await env.set(values);
      // env.sh doesn't accept these keys; they only exist in an .env an older Boundary wrote.
      const contents = await files.readText('stack', '.env');
      const next = contents === null ? null : removeEnvLines(contents, RETIRED_ENV_KEYS);
      if (next !== null && next !== contents) await files.writeText('stack', '.env', next);
    }
  }

  // OpenCode talks to llm-proxy on the compose network; the real key stays in the proxy.
  const openCodeConfigChanged = await updateOpenCodeLocalConfig(files, {
    baseUrl: LLM_PROXY_CLIENT_BASE_URL,
    apiKey: LLM_PROXY_PLACEHOLDER_KEY,
    modelId: llm.modelId,
  });
  return { openCodeConfigChanged };
}

/** The JSON object in `raw`, or null for a missing file or one cut off part way through a write. */
function parseConfig(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null;
  try {
    const value: unknown = JSON.parse(raw);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/** Returns whether the file changed. */
async function updateOpenCodeLocalConfig(
  files: StackFiles,
  llm: { baseUrl: string; apiKey: string; modelId: string }
): Promise<boolean> {
  const before = await files.readText('stack', OPENCODE_CONFIG_REL);
  // Unreadable JSON starts again from the stack's template, so one bad write can't block every apply.
  const config = parseConfig(before) ?? parseConfig(await files.readText('stack', 'opencode/opencode.json'));
  if (config === null) return false;

  config.model = `local/${llm.modelId}`;
  const provider = recordOf(config.provider);
  const local = recordOf(provider.local);
  const options = recordOf(local.options);
  options.baseURL = llm.baseUrl;
  if (llm.apiKey) {
    options.apiKey = llm.apiKey;
  }
  local.options = options;
  local.npm = local.npm ?? '@ai-sdk/openai-compatible';
  local.name = local.name ?? 'Local OpenAI-compatible';
  local.models = {
    ...(typeof local.models === 'object' && local.models ? local.models : {}),
    [llm.modelId]: { name: llm.modelId },
  };
  provider.local = local;
  config.provider = provider;

  const next = `${JSON.stringify(config, null, 2)}\n`;
  if (next === before) return false;
  // The stack mounts this one file into the opencode container.
  await files.writeText('stack', OPENCODE_CONFIG_REL, next, { inPlace: true });
  return true;
}
