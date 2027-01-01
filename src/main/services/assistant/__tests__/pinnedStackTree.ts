/**
 * The pinned stack release as files in a temp folder, for stack tests that render its compose
 * files. Reads the stack checkout's git objects only, never its working tree or `.env`.
 */
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { SOVEREIGN_AGENT_STACK_VERSION } from '../../../../shared/assistantStackConstants';
import { upsertEnvLines } from '../stackEnv';
import { defaultStackRoot } from './stackHarness';

const run = promisify(execFile);

/** The stack checkout holding the pinned tag, or null when there is none. */
export function pinnedStackCheckout(): string | null {
  const checkout = process.env.BOUNDARY_ASSISTANT_ROOT?.trim() || defaultStackRoot();
  try {
    execFileSync('git', ['-C', checkout!, 'rev-parse', '--verify', `${SOVEREIGN_AGENT_STACK_VERSION}^{commit}`], { stdio: 'ignore' });
    return checkout;
  } catch {
    return null;
  }
}

// What compose refuses to render without, as the stack's scripts/ci-stub-env.sh sets them.
const REQUIRED = ['NEO4J_PASSWORD', 'OPENCODE_SERVER_PASSWORD', 'LIGHTRAG_API_KEY', 'N8N_ENCRYPTION_KEY', 'N8N_USER_MANAGEMENT_JWT_SECRET', 'HERMES_DASHBOARD_PASSWORD', 'HERMES_DASHBOARD_AUTH_SECRET', 'SEARXNG_SECRET', 'LLM_PROXY_ADMIN_TOKEN'];

/** Writes the pinned release into `tree`, with a `.env` of made-up values made from its example. */
export function writePinnedStackTree(checkout: string, tree: string): void {
  execFileSync('bash', ['-c', 'git -C "$1" archive "$2" | tar -x -C "$3"', 'archive', checkout, SOVEREIGN_AGENT_STACK_VERSION, tree]);
  fs.writeFileSync(
    path.join(tree, '.env'),
    upsertEnvLines(fs.readFileSync(path.join(tree, '.env.example'), 'utf8'), {
      ...Object.fromEntries(REQUIRED.map((key) => [key, 'test-value'])),
      OPENCODE_WORKSPACE_HOST: '/Users/sam/workspace',
    })
  );
  for (const name of ['api-server', 'browser']) {
    fs.copyFileSync(path.join(tree, `compose/hermes/${name}.env.example`), path.join(tree, `compose/hermes/${name}.env`));
  }
}

export type RenderedService = { image?: string; environment?: Record<string, string | null> };

/** `docker compose config` in `tree`, by service name. `env` overrides the tree's `.env`. */
export async function renderPinnedStack(tree: string, env: Record<string, string>): Promise<Record<string, RenderedService>> {
  const docker = process.env.BOUNDARY_STACK_DOCKER?.trim() || 'docker';
  const { stdout } = await run(docker, ['compose', '-f', 'docker-compose.yml', 'config', '--format', 'json'], {
    cwd: tree,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ASSISTANT_DATA_ROOT: './data', ...env },
    maxBuffer: 32 * 1024 * 1024,
  });
  return (JSON.parse(stdout) as { services: Record<string, RenderedService> }).services;
}
