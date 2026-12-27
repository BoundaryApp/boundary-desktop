import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  BOUNDARY_SETUP_WEBUI_TITLE,
  BOUNDARY_SETUP_WORKSPACE,
} from '../../../shared/assistantStackConstants';
import { SCRIPT_TIMED_OUT } from '../stackHost/localScript';
import type { StackCommands } from '../stackHost/types';
import { persistDebugLog } from '../../persistDebugLog';
import { hasStackCapability, requireStackCapability } from '../stackHost/capabilities';
import { stackBashCommand, WINDOWS_BASH_MISSING } from '../stackHost/localBash';

export interface RunSovereignSetupOptions {
  projectRoot: string;
  workspaceRoot: string;
  workspace?: string;
  webuiTitle?: string;
  onProgress?: (message: string) => void;
  /** The stack host's `runScript`, for the stack folder `projectRoot`. */
  runScript: StackCommands['runScript'];
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export function buildSovereignSetupArgs(options: {
  workspaceRoot: string;
  workspace?: string;
  webuiTitle?: string;
}): string[] {
  return [
    'scripts/setup.sh',
    '--coding',
    // Shared Postgres + SQL MCP: adds db to COMPOSE_PROFILES and sets SQL_MCP_ENABLED=1.
    '--db',
    '--non-interactive',
    '--workspace',
    options.workspace ?? BOUNDARY_SETUP_WORKSPACE,
    '--title',
    options.webuiTitle ?? BOUNDARY_SETUP_WEBUI_TITLE,
    '--opencode-workspace',
    options.workspaceRoot,
  ];
}

/**
 * Build PATH / env so setup.sh can find openssl and python3.
 */
export function buildSovereignSetupEnv(
  baseEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  const pathParts = (env.PATH ?? '').split(path.delimiter).filter(Boolean);

  // Ensure common macOS locations are present for openssl / python3.
  for (const extra of ['/usr/bin', '/bin', '/usr/local/bin', '/opt/homebrew/bin']) {
    if (!pathParts.includes(extra)) {
      pathParts.push(extra);
    }
  }
  env.PATH = pathParts.join(path.delimiter);
  // From stack v0.3.11, setup.sh and crm.sh run their Python in the Hermes image through
  // `docker run` with the stack root bind-mounted. On a first install that pulls the Hermes image
  // inside setup.sh, under its timeout and with no pull progress. Keep the host python3 (checked
  // by checkPython3ForSetup) until that path has been tried on bundled Podman. A value already in
  // the env wins.
  env.STACK_PYTHON ??= 'host';
  return env;
}

function findBinaryOnPath(binary: string, env: NodeJS.ProcessEnv): string | null {
  for (const dir of (env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, binary);
    try {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    } catch {
      /* ignore */
    }
  }
  return null;
}

/**
 * Upstream setup.sh requires a `docker` CLI (`require_cmd docker`, `docker compose`,
 * `docker info`). Bundled Podman exposes `podman` + standalone `docker-compose`.
 * When `docker` is missing, install a shim that forwards to those binaries.
 */
export async function ensureDockerCompatibleCliOnPath(
  env: NodeJS.ProcessEnv,
  shimDir: string
): Promise<NodeJS.ProcessEnv> {
  // The shim is written into Boundary's own install, which only a provisioning host has.
  if (!hasStackCapability('provision')) return env;
  if (findBinaryOnPath('docker', env)) {
    return env;
  }

  const podmanPath = findBinaryOnPath('podman', env);
  if (!podmanPath) {
    return env;
  }

  const composePath = findBinaryOnPath('docker-compose', env);
  await fs.promises.mkdir(shimDir, { recursive: true });
  const shimPath = path.join(shimDir, 'docker');
  const composeBranch = composePath
    ? `exec "${composePath}" "$@"`
    : `exec "${podmanPath}" compose "$@"`;
  const script = [
    '#!/bin/sh',
    '# Boundary shim: setup.sh expects docker / docker compose.',
    'if [ "$1" = "compose" ]; then',
    '  shift',
    `  ${composeBranch}`,
    'fi',
    `exec "${podmanPath}" "$@"`,
    '',
  ].join('\n');
  await fs.promises.writeFile(shimPath, script, { mode: 0o755 });

  return {
    ...env,
    PATH: `${shimDir}${path.delimiter}${env.PATH ?? ''}`,
  };
}

/**
 * setup.sh runs python3 unconditionally (opencode.local.json, terminal backend sync)
 * and its scripts need 3.9+. On a Mac without the Command Line Tools, /usr/bin/python3
 * is a stub that offers the install and exits non-zero. Null when python3 is usable.
 */
export function checkPython3ForSetup(
  env: NodeJS.ProcessEnv,
  spawnFn: typeof spawn = spawn
): Promise<'missing' | 'too-old' | null> {
  return new Promise((resolve) => {
    const child = spawnFn(
      'python3',
      ['-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 9) else 3)'],
      { env, stdio: 'ignore' }
    );
    const timer = setTimeout(() => {
      child.kill();
      resolve('missing');
    }, 20_000);
    child.on('error', () => {
      clearTimeout(timer);
      resolve('missing');
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? null : code === 3 ? 'too-old' : 'missing');
    });
  });
}

export function python3SetupError(
  problem: 'missing' | 'too-old',
  platform: NodeJS.Platform = process.platform
): string {
  if (problem === 'too-old') {
    return 'The agent stack’s setup needs Python 3.9 or newer. Update python3, then try again.';
  }
  if (platform === 'win32') {
    // Windows' own python3 is a Microsoft Store shortcut that exits non-zero until installed.
    return 'The agent stack’s setup needs Python 3.9 or newer. Install it from python.org or the ' +
      'Microsoft Store so that `python3` runs in Git Bash, then try again.';
  }
  if (platform !== 'darwin') {
    return 'The agent stack’s setup needs Python 3.9 or newer. Install python3 with your package ' +
      'manager, then try again.';
  }
  return 'The agent stack’s setup needs Python 3 on this Mac. Install Apple’s Command Line Tools ' +
    '(accept the macOS prompt, or run `xcode-select --install` in Terminal), then try again.';
}

/**
 * Run upstream scripts/setup.sh in the Boundary-owned project directory.
 */
export async function runSovereignSetup(
  options: RunSovereignSetupOptions
): Promise<void> {
  requireStackCapability('provision');
  const setupScript = path.join(options.projectRoot, 'scripts', 'setup.sh');
  if (!fs.existsSync(setupScript)) {
    throw new Error(`Missing setup.sh at ${setupScript}`);
  }

  await fs.promises.mkdir(options.workspaceRoot, { recursive: true });

  const args = buildSovereignSetupArgs({
    workspaceRoot: options.workspaceRoot,
    workspace: options.workspace,
    webuiTitle: options.webuiTitle,
  });

  options.onProgress?.(
    'Running sovereign-agent-stack setup.sh (secrets, data/, profiles)…'
  );

  const timeoutMs = options.timeoutMs ?? 300_000;
  const shimDir = path.join(options.projectRoot, '.boundary-bin');
  let env = buildSovereignSetupEnv(options.env ?? process.env);
  persistDebugLog('sovereign-setup', 'runSovereignSetup begin', {
    projectRoot: options.projectRoot,
    isPackagedHint: Boolean(process.resourcesPath),
  });
  // Fresh-Mac simulation: hide real Docker Desktop CLIs after system bins are re-added.
  // Keep DOCKER_HOST / CONTAINERS_CONF from the resolved container runtime.
  if (env.BOUNDARY_EMULATE_NO_DOCKER === '1') {
    const filtered = (env.PATH ?? '')
      .split(path.delimiter)
      .filter(Boolean)
      .filter((dir) => {
        try {
          return !fs.existsSync(path.join(dir, 'docker'));
        } catch {
          return true;
        }
      });
    env = { ...env, PATH: filtered.join(path.delimiter) };
  }

  env = await ensureDockerCompatibleCliOnPath(env, shimDir);

  // runLocalScript would refuse too, but say so before the python3 check, whose failure on a
  // Windows machine without Git Bash would point at the wrong fix.
  if (!stackBashCommand(env)) {
    throw new Error(WINDOWS_BASH_MISSING);
  }

  const pythonProblem = await checkPython3ForSetup(env);
  if (pythonProblem) {
    throw new Error(python3SetupError(pythonProblem));
  }

  let stdout = '';
  let stderr = '';
  let lastProgressAt = Date.now();
  let lastNonSetupEmit = 0;
  const setupStartedAt = Date.now();

  const heartbeat = setInterval(() => {
    if (Date.now() - lastProgressAt < 2_500) return;
    const elapsedSec = Math.floor((Date.now() - setupStartedAt) / 1000);
    options.onProgress?.(`Running sovereign-agent-stack setup.sh… ${elapsedSec}s`);
  }, 2_500);

  const noteProgress = (message: string): void => {
    lastProgressAt = Date.now();
    options.onProgress?.(message);
  };
  /** Other output that looks like progress, at most one line every three seconds. */
  const noteOtherProgress = (line: string): void => {
    const now = Date.now();
    if (now - lastNonSetupEmit < 3_000) return;
    lastNonSetupEmit = now;
    noteProgress(line.slice(0, 120));
  };

  const timeoutLine = `setup.sh timed out after ${timeoutMs}ms`;
  let code: number;
  try {
    const [script, ...scriptArgs] = args;
    code = await options.runScript(script, scriptArgs, {
      env,
      timeoutMs,
      timeoutLine,
      onStdout: (line) => {
        stdout += `${line}\n`;
        const trimmed = line.trim();
        if (trimmed.startsWith('[setup]')) {
          noteProgress(trimmed);
        } else if (
          /docker|podman|pull|build|compos|image|secret|profil/i.test(trimmed) &&
          trimmed.length > 8
        ) {
          noteOtherProgress(trimmed);
        }
      },
      onStderr: (line) => {
        stderr += `${line}\n`;
        const trimmed = line.trim();
        if (
          trimmed &&
          /docker|podman|pull|build|compos|error|warn/i.test(trimmed) &&
          trimmed.length > 8
        ) {
          noteOtherProgress(trimmed);
        }
      },
    });
  } finally {
    clearInterval(heartbeat);
  }
  if (code === SCRIPT_TIMED_OUT) throw new Error(timeoutLine);

  if (code === 0) return;
  const output = `${stderr}\n${stdout}`.trim();
  throw new Error(`setup.sh exited with code ${code ?? 'unknown'}.\n${output}`.trim());
}

/** Exported for tests */
export const __test = {
  ensureDockerCompatibleCliOnPath,
  findBinaryOnPath,
};
