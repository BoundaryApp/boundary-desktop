/**
 * The stack this session talks to as a stack host, and the access other services use to run compose and scripts in it.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BOUNDARY_ASSISTANT_BASE_COMPOSE_FILE, BOUNDARY_ASSISTANT_PROJECT_NAME } from '../../../shared/assistantStackConstants';
import {
  getContainerRuntime,
  runCli,
  runCompose,
  runComposeStreaming,
} from '../containerRuntime';
import { projectEnvVia, type ProjectEnv } from './projectEnv';
import { readStackEnv } from './stackEnv';
import { resolveAssistantUserContentRoot } from './assistantPaths';
import { getStoredAssistantPorts } from './AssistantStackStore';
import { isLocalAssistantStackMode, stackMode } from './localStackMode';
import { resolveActiveAssistantRoot, tryResolveAssistantRoot } from './resolveAssistantRoot';
import { createLocalStackHost } from '../stackHost/localStackHost';
import { localRunScript } from '../stackHost/localScript';
import { connectedSshStackHost, getStackFiles, stackFilesAt } from '../stackHost/activeStack';
import type {
  ComposeStreamingOptions,
  RunScriptOptions,
  StackCommands,
  StackHost,
} from '../stackHost/types';
import { type HermesConfigCompose } from './hermesProfileLimits';
import { buildSovereignSetupEnv, ensureDockerCompatibleCliOnPath } from './runSovereignSetup';
import { buildBoundaryComposeContext, runBoundaryCompose } from './stackCompose';
import { writeHermesConfig } from './hermesConfigWrite';

function liveLocalStackFileArgs(root: string): string[] {
  const overridePath = path.join(root, 'docker-compose.override.yml');
  const fileArgs = ['-f', BOUNDARY_ASSISTANT_BASE_COMPOSE_FILE];
  if (fs.existsSync(overridePath)) {
    fileArgs.push('-f', overridePath);
  }
  return fileArgs;
}

export async function runLiveLocalStackCompose(
  args: string[],
  options: { timeout?: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {}
): Promise<{ stdout: string; stderr: string }> {
  const { root, error } = tryResolveAssistantRoot();
  if (!root) {
    throw new Error(error ?? 'Assistant root not found');
  }
  const runtime = await getContainerRuntime();
  const fileArgs = liveLocalStackFileArgs(root);
  return runCompose(runtime, [...fileArgs, ...args], {
    cwd: root,
    timeout: options.timeout,
    env: options.env,
    signal: options.signal,
  });
}

/**
 * Compose against the stack this session talks to: the developer's checkout (its own files,
 * no Boundary overlay) in local-stack mode, else Boundary's project.
 */
function activeStackCompose(): HermesConfigCompose {
  return isLocalAssistantStackMode() ? runLiveLocalStackCompose : runBoundaryCompose;
}

export interface AssistantStackAccess {
  /** Compose against the stack Boundary talks to (its own, or the developer's in local-stack mode). */
  compose: HermesConfigCompose;
  /** The same, with `input` on stdin. Resolves with the exit code instead of throwing. */
  composeWithInput: (
    args: string[],
    input: string,
    options?: { timeout?: number }
  ) => Promise<{ stdout: string; stderr: string; code: number | null }>;
  /**
   * The same, with each stdout and stderr line passed to `onLine`. Resolves with the exit code;
   * `cancelled` is true when `signal` stopped it.
   */
  composeStreaming: (
    args: string[],
    options: {
      onLine: (line: string) => void;
      env?: NodeJS.ProcessEnv;
      timeout?: number;
      signal?: AbortSignal;
    }
  ) => Promise<{ stdout: string; stderr: string; code: number | null; cancelled: boolean }>;
  /**
   * Environment for a stack script run from `root`: the runtime's PATH and DOCKER_HOST, a
   * `docker` shim when only Podman is installed, and (managed mode) COMPOSE_PROJECT_NAME,
   * COMPOSE_FILE and Boundary's compose env, so the script's own `docker compose` calls reach
   * the same project. `profiles` are added to COMPOSE_PROFILES.
   */
  scriptEnv: (profiles: string[]) => Promise<NodeJS.ProcessEnv>;
  /** Compose from the stack folder with `scriptEnv(profiles)`. Rejects on a non-zero exit. */
  scriptCompose: StackCommands['scriptCompose'];
  /** The container CLI from the stack folder with `scriptEnv([])`. */
  scriptCli: StackCommands['scriptCli'];
  /**
   * Runs `bash <script> <args>` from the stack folder (`script` is relative to it) and resolves
   * with the exit code: 124 timed out, 127 bash didn't start, 130 cancelled.
   */
  runScript: (script: string, args: string[], options: RunScriptOptions) => Promise<number>;
  /**
   * Writes mapping entries into one Hermes profile's `config.yaml` through the one-run apply
   * (hermesConfigApply.ts), each whole and only when it differs, with the values on stdin.
   * Nothing is written when the profile's folder doesn't exist. Rejects when the profile isn't
   * written.
   */
  writeHermesEntries: (profile: string, entries: Array<[string, unknown]>) => Promise<void>;
}

/** `a,b` plus `extra`, without duplicates or empty entries. */
function withComposeProfiles(csv: string | undefined, extra: string[]): string {
  const profiles = (csv ?? '').split(',').map((p) => p.trim()).filter(Boolean);
  for (const p of extra) if (!profiles.includes(p)) profiles.push(p);
  return profiles.join(',');
}

/** Compose and script environment for the stack at `root` on this machine. */
function localStackCommands(root: string): StackCommands {
  const local = stackMode().kind === 'local';
  const stream = async (args: string[], options: ComposeStreamingOptions = {}) => {
    const streamOptions = {
      timeout: options.timeout,
      input: options.input,
      signal: options.signal,
      onStdoutLine: options.onLine,
      onStderrLine: options.onLine,
    };
    if (local) {
      const runtime = await getContainerRuntime();
      return runComposeStreaming(runtime, [...liveLocalStackFileArgs(root), ...args], {
        ...streamOptions,
        cwd: root,
        env: options.env,
      });
    }
    const ctx = await buildBoundaryComposeContext({ env: options.env });
    return runComposeStreaming(ctx.runtime, [...ctx.projectArgs, ...args], {
      ...streamOptions,
      cwd: ctx.root,
      env: ctx.env,
    });
  };
  const scriptEnv = async (profiles: string[]): Promise<NodeJS.ProcessEnv> => {
    let env: NodeJS.ProcessEnv;
    if (local) {
      const runtime = await getContainerRuntime();
      // The checkout's .env names its profiles; a COMPOSE_PROFILES set here replaces it.
      const fileProfiles = (await readStackEnv(stackFilesAt(root), 'stack', '.env')).COMPOSE_PROFILES;
      env = {
        ...runtime.env,
        COMPOSE_PROFILES: withComposeProfiles(runtime.env.COMPOSE_PROFILES ?? fileProfiles, profiles),
      };
    } else {
      const ctx = await buildBoundaryComposeContext();
      const files: string[] = [];
      for (let i = 0; i < ctx.projectArgs.length - 1; i += 1) {
        if (ctx.projectArgs[i] === '-f') files.push(ctx.projectArgs[i + 1]);
      }
      env = {
        ...ctx.runtime.env,
        ...ctx.env,
        COMPOSE_PROJECT_NAME: BOUNDARY_ASSISTANT_PROJECT_NAME,
        COMPOSE_FILE: files.join(path.delimiter),
        COMPOSE_PROFILES: withComposeProfiles(ctx.env.COMPOSE_PROFILES, profiles),
      };
    }
    // Never write into a developer's checkout: their shim goes in the temp folder.
    const shimDir = local
      ? path.join(os.tmpdir(), 'boundary-docker-shim')
      : path.join(root, '.boundary-bin');
    return ensureDockerCompatibleCliOnPath(buildSovereignSetupEnv(env), shimDir);
  };
  return {
    compose: activeStackCompose(),
    composeStreaming: stream,
    runScript: localRunScript(root),
    scriptEnv,
    scriptCompose: async (args, options = {}) => {
      const [env, runtime] = await Promise.all([scriptEnv(options.profiles ?? []), getContainerRuntime()]);
      return runCompose(runtime, args, { cwd: root, env, timeout: options.timeout });
    },
    scriptCli: async (args, options = {}) => {
      const [env, runtime] = await Promise.all([scriptEnv([]), getContainerRuntime()]);
      return runCli(runtime, args, { cwd: root, env, timeout: options.timeout });
    },
  };
}

/**
 * Commands for the stack in the folder `root`, for code that is setting up that folder before
 * it is the stack this session talks to (`getStackHost` needs a resolvable root). Only the
 * local host exists (ADR 0062).
 */
export function stackCommandsAt(root: string): StackCommands {
  return localStackCommands(root);
}

/**
 * The stack this session talks to, as a stack host (ADR 0062): the SSH host when the stored
 * location names one (opened by `selectStackHost`; throws `StackHostNotConnected` before
 * that), otherwise the managed install, or the developer's checkout in local-stack mode.
 */
function getStackHost(): StackHost {
  const ssh = connectedSshStackHost();
  if (ssh) return ssh;
  const { root, error } = tryResolveAssistantRoot();
  if (!root) throw new Error(error ?? 'Assistant root not found');
  return createLocalStackHost({
    stackRoot: root,
    userContentRoot: () => resolveAssistantUserContentRoot(root),
    ports: getStoredAssistantPorts,
    commands: localStackCommands(root),
  });
}

/**
 * The project `.env` of the stack this session talks to, changed through the stack's `env.sh`
 * (remote stack plan, phase 3a). The stack is looked up on each call, so the object can be kept.
 */
export function getProjectEnv(): ProjectEnv {
  // The folder `getStackFiles` finds: before the stack is installed, the managed install's.
  const current = () =>
    projectEnvVia(connectedSshStackHost()?.commands ?? localStackCommands(resolveActiveAssistantRoot()), getStackFiles());
  return { set: (values) => current().set(values), unset: (keys) => current().unset(keys) };
}

/** The project `.env` of the stack in the folder `root`, for code that is setting it up. */
export function projectEnvAt(root: string): ProjectEnv {
  return projectEnvVia(stackCommandsAt(root), stackFilesAt(root));
}

/** For services that write into Hermes's profiles and run commands in the stack's containers. */
export function getAssistantStackAccess(): AssistantStackAccess {
  const host = getStackHost();
  return {
    compose: host.commands.compose,
    composeWithInput: (args, input, options = {}) =>
      host.commands.composeStreaming(args, { timeout: options.timeout, input }),
    composeStreaming: (args, options) => host.commands.composeStreaming(args, options),
    scriptEnv: (profiles) => host.commands.scriptEnv(profiles),
    scriptCompose: (args, options) => host.commands.scriptCompose(args, options),
    scriptCli: (args, options) => host.commands.scriptCli(args, options),
    runScript: (script, args, options) => host.commands.runScript(script, args, options),
    writeHermesEntries: async (profile, entries) => {
      await writeHermesConfig(
        {
          files: host.files,
          composeWithInput: (args, input, opts = {}) => host.commands.composeStreaming(args, { timeout: opts.timeout, input }),
        },
        [{ profile, set: [], entries }],
        { required: [profile], quiet: true }
      );
    },
  };
}

/**
 * The stack's compose folder and `data/` on this computer. Only the local host has them: on an
 * SSH host this throws `SshStackHostError` `not_local`, so code that still needs them fails by
 * name (remote stack plan, phase 4d lists it).
 */
export function getLocalStackPaths(): { root: string; dataRoot: string } {
  const { stack, data } = getStackHost().localPaths;
  return { root: stack, dataRoot: data };
}
