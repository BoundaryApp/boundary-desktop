/**
 * Shared setup for the stack contract suite (`bun run test:stack`, ADR 0031 §1). The suite runs
 * Boundary's own clients against a running agent stack; nothing here runs in the default test
 * run or CI.
 *
 * Which stack:
 *   BOUNDARY_ASSISTANT_ROOT  the stack's compose folder (default: `assistant` beside this checkout)
 *   BOUNDARY_STACK_PORTS     `default-ports` (default) or `offset-ports`
 *   BOUNDARY_STACK_PORT_OFFSET the offset in `offset-ports` mode (default 10000; Boundary picks
 *                            20000 or 30000 when the lower set is busy)
 *   BOUNDARY_STACK_CONTAINER the Hermes container (default: the running `hermes` service of that
 *                            compose folder)
 *   BOUNDARY_STACK_DOCKER    the container CLI (default `docker`)
 *
 * Credentials come from the stack's own files, read by Boundary's helpers
 * (resolveDashboardCredentials, resolveApiServerKey).
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  BOUNDARY_ASSISTANT_OVERLAY_FILENAME,
  BOUNDARY_ASSISTANT_PROJECT_NAME,
  portsForIsolationMode,
} from "../../../../shared/assistantStackConstants";
import type {
  AssistantStackIsolationMode,
  AssistantStackPorts,
} from "../../../../shared/types/assistantStack";

export interface StackTarget {
  root: string;
  isolation: AssistantStackIsolationMode;
  ports: AssistantStackPorts;
  /** The offset in `offset-ports` mode; undefined for Boundary's default. */
  portOffset?: number;
  container: string;
  docker: string;
}

export type StackProbe =
  { ok: true; target: StackTarget } | { ok: false; reason: string };

function quietExec(file: string, args: string[]): string | null {
  try {
    return execFileSync(file, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 15_000,
    });
  } catch {
    return null;
  }
}

/** `assistant` beside the main checkout, found from git so a worktree resolves it too. */
export function defaultStackRoot(): string | null {
  const common = quietExec("git", [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ])?.trim();
  return common ? path.resolve(path.dirname(common), "..", "assistant") : null;
}

function findHermesContainer(docker: string, root: string): string | null {
  const out = quietExec(docker, [
    "ps",
    "--filter",
    "label=com.docker.compose.service=hermes",
    "--filter",
    `label=com.docker.compose.project.working_dir=${root}`,
    "--format",
    "{{.Names}}",
  ]);
  return (
    out
      ?.split("\n")
      .map((l) => l.trim())
      .find(Boolean) ?? null
  );
}

/** Resolve the stack from the environment, without contacting it. */
export function resolveStackTarget(): StackProbe {
  const root =
    process.env.BOUNDARY_ASSISTANT_ROOT?.trim() || defaultStackRoot();
  if (!root || !fs.existsSync(path.join(root, "docker-compose.yml"))) {
    return {
      ok: false,
      reason: `no stack folder (set BOUNDARY_ASSISTANT_ROOT; looked at ${root ?? "nothing"})`,
    };
  }
  const isolation: AssistantStackIsolationMode =
    process.env.BOUNDARY_STACK_PORTS === "offset-ports"
      ? "offset-ports"
      : "default-ports";
  const offsetText = process.env.BOUNDARY_STACK_PORT_OFFSET?.trim();
  const offset = offsetText ? Number(offsetText) : undefined;
  if (offset !== undefined && !Number.isInteger(offset)) {
    return {
      ok: false,
      reason: `BOUNDARY_STACK_PORT_OFFSET isn't a whole number: ${offsetText}`,
    };
  }
  const docker = process.env.BOUNDARY_STACK_DOCKER?.trim() || "docker";
  const container =
    process.env.BOUNDARY_STACK_CONTAINER?.trim() ||
    findHermesContainer(docker, root);
  if (!container) {
    return {
      ok: false,
      reason: `no running hermes container for ${root} (set BOUNDARY_STACK_CONTAINER)`,
    };
  }
  const running = quietExec(docker, [
    "inspect",
    "-f",
    "{{.State.Running}}",
    container,
  ])?.trim();
  if (running !== "true") {
    return { ok: false, reason: `container ${container} isn't running` };
  }
  return {
    ok: true,
    target: {
      root,
      isolation,
      ports: portsForIsolationMode(isolation, offset),
      portOffset: offset,
      container,
      docker,
    },
  };
}

/** The resolved stack, once its dashboard answers HTTP. Says why when it isn't reachable. */
export async function probeStack(): Promise<StackProbe> {
  const probe = await reachStack();
  if (probe.ok === false)
    console.warn(`[test:stack] skipping: ${probe.reason}`);
  return probe;
}

async function reachStack(): Promise<StackProbe> {
  const resolved = resolveStackTarget();
  if (!resolved.ok) return resolved;
  const url = `http://127.0.0.1:${resolved.target.ports.dashboard}/`;
  try {
    await fetch(url, { signal: AbortSignal.timeout(5_000) });
  } catch {
    return { ok: false, reason: `the dashboard at ${url} doesn't answer` };
  }
  return resolved;
}

/** Title suffix that says why a file's checks were skipped. */
export function skipNote(probe: StackProbe): string {
  return probe.ok === false ? ` (skipped: ${probe.reason})` : "";
}

export type StackScriptEnv =
  { ok: true; env: NodeJS.ProcessEnv } | { ok: false; reason: string };

/**
 * Environment for running the stack's own scripts (`addon.sh`, `env.sh`) against the stack under
 * test, so their `docker compose` calls reach the project the running Hermes container belongs
 * to: this process's environment with COMPOSE_PROJECT_NAME and COMPOSE_FILE taken from that
 * container's compose labels.
 *
 * Not available for a Boundary-managed stack (project `boundary-assistant`, or Boundary's
 * overlay among its compose files). Boundary builds that stack's compose environment from the
 * app's stored settings (ports, profiles, coding folders, web search mode), which the test
 * process doesn't hold; a script run without it starts a second project on the same checkout,
 * and with a wrong value it recreates Boundary's containers. Cases that run scripts which call
 * compose skip there with the returned reason.
 */
export function stackScriptEnv(target: StackTarget): StackScriptEnv {
  const out = quietExec(target.docker, [
    "inspect",
    "-f",
    '{{index .Config.Labels "com.docker.compose.project"}}\n{{index .Config.Labels "com.docker.compose.project.config_files"}}',
    target.container,
  ]);
  const [project = "", configFiles = ""] = (out ?? "").split("\n").map((l) => l.trim());
  if (!project) {
    return { ok: false, reason: `no compose project label on ${target.container}` };
  }
  const files = configFiles.split(",").map((f) => f.trim()).filter(Boolean);
  if (
    project === BOUNDARY_ASSISTANT_PROJECT_NAME ||
    files.some((f) => path.basename(f) === BOUNDARY_ASSISTANT_OVERLAY_FILENAME)
  ) {
    return {
      ok: false,
      reason: `the stack under test is Boundary's (compose project ${project}); its scripts need the app's compose environment, which a test can't build`,
    };
  }
  return {
    ok: true,
    env: {
      ...process.env,
      COMPOSE_PROJECT_NAME: project,
      ...(files.length > 0 ? { COMPOSE_FILE: files.join(path.delimiter) } : {}),
    },
  };
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

/**
 * Run a command in the Hermes container with `input` on stdin. Resolves with the exit code; the
 * child is stopped by its own PID on timeout.
 */
export function execInHermes(
  target: StackTarget,
  command: string[],
  options: {
    input?: string;
    env?: Record<string, string>;
    timeoutMs?: number;
  } = {},
): Promise<ExecResult> {
  const envArgs = Object.entries(options.env ?? {}).flatMap(([k, v]) => [
    "-e",
    `${k}=${v}`,
  ]);
  const child = spawn(
    target.docker,
    ["exec", "-i", ...envArgs, target.container, ...command],
    {
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
  child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
  child.stdin.end(options.input ?? "");
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => child.kill("SIGTERM"),
      options.timeoutMs ?? 60_000,
    );
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code });
    });
  });
}

/** Run a Python program in the container; it prints one JSON line last. */
export async function pythonJsonInHermes<T>(
  target: StackTarget,
  program: string,
  options: { env?: Record<string, string>; timeoutMs?: number } = {},
): Promise<T> {
  const out = await execInHermes(target, ["python3", "-"], {
    input: program,
    env: options.env,
    timeoutMs: options.timeoutMs,
  });
  const last = out.stdout.trim().split("\n").at(-1) ?? "";
  try {
    return JSON.parse(last) as T;
  } catch {
    const errLine = out.stderr.trim().split("\n").at(-1) ?? "";
    throw new Error(
      `python in ${target.container} exited ${out.code} without a result: ${errLine}`,
    );
  }
}
