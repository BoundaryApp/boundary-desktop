import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { localRunScript } from '../../stackHost/localScript';
import { defaultStackRoot } from './stackHarness';

// Shared by the `sessions.sh` stack cases: the stack's `scripts/` and compose file copied into a
// temp folder, and `SESSIONS_PY` (the script's own test hook) pointing the module at a throwaway
// container of the pinned Hermes image over a synthetic Hermes home. No real chat is read and
// nothing in the stack tree changes. Needs the stack's checkout, Docker and the image.

export const stackRoot = process.env.BOUNDARY_ASSISTANT_ROOT?.trim() || defaultStackRoot();

function pinnedImage(): string | null {
  if (!stackRoot) return null;
  try {
    const compose = fs.readFileSync(path.join(stackRoot, 'docker-compose.yml'), 'utf8');
    const tag = /hermes-agent:\$\{HERMES_AGENT_IMAGE_TAG:-([^}]+)\}/.exec(compose)?.[1];
    return tag ? `nousresearch/hermes-agent:${tag}` : null;
  } catch {
    return null;
  }
}

function imagePresent(image: string | null): boolean {
  if (!image) return false;
  try {
    execFileSync('docker', ['image', 'inspect', image], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export const hermesImage = pinnedImage();
export const hermesImageReady = imagePresent(hermesImage);
const hasScript = !!stackRoot && fs.existsSync(path.join(stackRoot, 'scripts', 'sessions.sh'));
export const sessionsStackReady = hasScript && hermesImageReady;
export const sessionsSkipReason = !hasScript
  ? 'no scripts/sessions.sh in the stack folder'
  : `${hermesImage ?? 'the Hermes image'} not present`;

/**
 * From v0.3.24 the module imports `hermes_profiles` from /bootstrap, where the stack's compose file
 * mounts it in the `hermes` service. Older stacks have no such file and need no mount.
 */
const profilesModule = path.join(stackRoot ?? '', 'scripts', 'lib', 'hermes_profiles.py');
const bootstrapMount =
  stackRoot && fs.existsSync(profilesModule) ? ['-v', `${profilesModule}:/bootstrap/hermes_profiles.py:ro`] : [];

/** Python in the pinned image with `homeDir` as the Hermes home. */
export const hermesPython = (homeDir: string): string[] => [
  'docker', 'run', '--rm', '-i', '-u', 'hermes', '-v', `${homeDir}:/opt/data`, ...bootstrapMount, '-w', '/opt/hermes',
  '--entrypoint', '/opt/hermes/.venv/bin/python', hermesImage!,
];

/** Runs `code` with Python in the image over `homeDir` and returns its stdout. */
export function runHermesPython(homeDir: string, code: string): string {
  const [cmd, ...args] = hermesPython(homeDir);
  return execFileSync(cmd, [...args, '-'], { input: code, stdio: ['pipe', 'pipe', 'pipe'] }).toString();
}

/** A temp folder with a copy of the stack's scripts and compose file under `stack/`. */
export function makeStackCopy(prefix: string): { tmp: string; stack: string } {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const stack = path.join(tmp, 'stack');
  fs.mkdirSync(stack);
  fs.cpSync(path.join(stackRoot!, 'scripts'), path.join(stack, 'scripts'), { recursive: true });
  fs.copyFileSync(path.join(stackRoot!, 'docker-compose.yml'), path.join(stack, 'docker-compose.yml'));
  fs.writeFileSync(path.join(stack, '.env'), '');
  return { tmp, stack };
}

/**
 * Adds a profile to a Hermes home, writable by the image's hermes user. Hermes v1.0 only counts a
 * folder that holds an identity file such as config.yaml or SOUL.md.
 */
export function makeHermesProfile(home: string, name: string): void {
  const dir = path.join(home, 'profiles', name);
  const config = path.join(dir, 'config.yaml');
  fs.mkdirSync(dir);
  fs.writeFileSync(config, '{}\n');
  fs.chmodSync(config, 0o666);
  fs.chmodSync(dir, 0o777);
}

/** A Hermes home with the given profiles, writable by the image's hermes user. */
export function makeHermesHome(home: string, profiles: string[]): void {
  fs.mkdirSync(path.join(home, 'profiles'), { recursive: true });
  for (const dir of [home, path.join(home, 'profiles')]) fs.chmodSync(dir, 0o777);
  for (const name of profiles) makeHermesProfile(home, name);
}

/** The image wrote as the hermes user; hand the files back before removing the temp folder. */
export function removeStackCopy(tmp: string | undefined): void {
  if (!tmp) return;
  try {
    execFileSync('docker', ['run', '--rm', '-u', '0', '-v', `${tmp}:/t`, '--entrypoint', 'chown', hermesImage!, '-R', `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`, '/t'], { stdio: 'ignore' });
  } catch {
    /* best effort */
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}

/** Boundary's runner on the stack copy, the way the managed and local stacks run scripts. */
export const stackCommands = (stack: string) => ({
  runScript: localRunScript(stack),
  scriptEnv: async () => ({ PATH: process.env.PATH, HOME: process.env.HOME }),
});

/**
 * Seeds `sessions` (id, message count, optional title) into each store path inside the home.
 * Writes through Hermes's storage interface (`persistence_assembly.open_persistence` on the
 * store's profile home, then `maintenance.import_sessions`), as the stack's
 * `scripts/lib/sessions_move.py` does: Hermes v1.0.0 took `import_sessions` off `SessionDB`.
 */
export function seedSessions(homeDir: string, marker: string, stores: Record<string, Array<{ id: string; messages: number; title?: string }>>): void {
  const code = `
import json, sys, time
sys.path.insert(0, "/opt/hermes")
from pathlib import Path
import persistence_assembly as pa
stores = json.loads(${JSON.stringify(JSON.stringify(stores))})
for path, sessions in stores.items():
    rows = [{"id": s["id"], "source": "cli", "title": s.get("title") or f"${marker} {s['id']}",
             "started_at": time.time() - 100,
             "messages": [{"role": "user" if i % 2 == 0 else "assistant", "content": f"${marker} {s['id']} {i}",
                           "timestamp": time.time() - 50 + i} for i in range(s["messages"])]} for s in sessions]
    handle = pa.open_persistence(pa.profile_scope(home=Path(path).parent))
    try:
        res = handle.maintenance.import_sessions(rows)
        assert res.ok and res.imported == len(rows), (res.ok, res.imported, list(res.errors))
    finally:
        handle.close()
`;
  runHermesPython(homeDir, code);
}
