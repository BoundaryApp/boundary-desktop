import fs from 'node:fs';
import path from 'node:path';
import { APP_NAME } from '../../../shared/buildIdentity';

/**
 * The stack's setup.sh, add-on scripts and profile sync are bash scripts. macOS and Linux have
 * bash. On Windows they need Git Bash until a later phase runs them inside the container
 * engine's own Linux distribution (docs/windows-linux-plan.md, phase 4).
 */
export const WINDOWS_BASH_MISSING = `On Windows, ${APP_NAME}’s agent stack setup needs Git Bash for now. Install Git for Windows from git-scm.com, then try again.`;

/**
 * `bash.exe` in System32 or WindowsApps is the WSL launcher. It runs bash inside a Linux
 * distribution, which gets neither this environment nor the Windows docker CLI, so it is skipped.
 */
const WSL_LAUNCHER_DIR = /\\(system32|windowsapps)\\?$/i;

/** The bash to run the stack's scripts with, or null on Windows when no Git Bash is found. */
export function stackBashCommand(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  exists: (file: string) => boolean = fs.existsSync
): string | null {
  if (platform !== 'win32') return 'bash';
  const programFiles = env.ProgramW6432 || env.ProgramFiles || 'C:\\Program Files';
  const candidates = [
    // Windows environment keys are case-insensitive: Path, PATH or path.
    ...(Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '')
      .split(path.win32.delimiter)
      .filter((dir) => dir && !WSL_LAUNCHER_DIR.test(dir))
      .map((dir) => path.win32.join(dir, 'bash.exe')),
    path.win32.join(programFiles, 'Git', 'bin', 'bash.exe'),
    ...(env.LOCALAPPDATA ? [path.win32.join(env.LOCALAPPDATA, 'Programs', 'Git', 'bin', 'bash.exe')] : []),
  ];
  return candidates.find((file) => exists(file)) ?? null;
}
