/**
 * Stack contract: the `cron_fence` mark Boundary writes on calendar entries (CR 0036 R2/R3,
 * stack v0.3.20). Runs only under `bun run test:stack`.
 *
 * The fence runs in a throwaway container from the running Hermes container's image, with the
 * stack checkout's bootstrap script, `profile_config.py`, `addon_manifest.py` (with the
 * `addonspec` package it imports from v0.3.24), the bootstrap helpers v0.3.24 added and `addons/`
 * mounted read-only, as `hermes-api-bootstrap` mounts them, and `HERMES_BOOTSTRAP_ONLY=cron-fence`
 * as `scripts/cron-fence.sh` sets it. `HERMES_HOME` is a folder under the container's /tmp holding
 * one profile written from Boundary's own entry builders, so no real profile or data folder is
 * mounted. Add-on stores aren't mounted either; the CalDAV address is fenced by its manifest.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { calendarMcpEntry, macCalendarMcpEntry } from '../calendar/calendarModel';
import { HERMES_BRIDGE_SERVER_KEY } from '../../hostBridge/hermesProvision';
import { probeStack, skipNote, type ExecResult, type StackTarget } from './stackHarness';

const probe = await probeStack();

const PROFILE = 'contract-cron';

function run(docker: string, args: string[], input = ''): Promise<ExecResult> {
  const child = spawn(docker, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
  child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
  child.stdin.end(input);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => child.kill('SIGTERM'), 120_000);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code });
    });
  });
}

/**
 * Write stdin as the profile's config.yaml (JSON is YAML), run the fence on that profile, then
 * print the fence's log on stderr and the profile's config as one JSON line on stdout.
 */
const SCRIPT = `
set -e
export HERMES_HOME="$(mktemp -d /tmp/boundary-cron-fence.XXXXXX)"
mkdir -p "$HERMES_HOME/profiles/${PROFILE}"
cat > "$HERMES_HOME/profiles/${PROFILE}/config.yaml"
HERMES_BOOTSTRAP_ONLY=cron-fence HERMES_CRON_FENCE_PROFILE=${PROFILE} /bin/sh /bootstrap/bootstrap-api-profile.sh >&2
python3 -c 'import json, sys; sys.path.insert(0, "/bootstrap"); from profile_config import load; print(json.dumps(load(sys.argv[1])))' "$HERMES_HOME/profiles/${PROFILE}/config.yaml"
`;

async function fence(target: StackTarget, servers: Record<string, unknown>): Promise<{ cron: unknown; log: string }> {
  const image = await run(target.docker, ['inspect', '-f', '{{.Config.Image}}', target.container]);
  if (image.code !== 0) throw new Error(`docker inspect ${target.container} failed: ${image.stderr.trim()}`);
  const mount = (from: string, to: string) => ['-v', `${path.join(target.root, from)}:${to}:ro`];
  // Mounted when the checkout has them, as hermes-api-bootstrap does from v0.3.24: the addonspec
  // package addon_manifest.py imports, the profile rule, and the cron fence the bootstrap runs
  // (with instance_reconcile.py, which it imports beside it).
  const optional = [
    ['scripts/lib/addonspec', '/bootstrap/addonspec'],
    ['scripts/lib/hermes_profiles.sh', '/bootstrap/hermes_profiles.sh'],
    ['compose/hermes/cron_fence.py', '/bootstrap/cron_fence.py'],
    ['compose/hermes/instance_reconcile.py', '/bootstrap/instance_reconcile.py'],
  ].flatMap(([from, to]) => (fs.existsSync(path.join(target.root, from)) ? mount(from, to) : []));
  const out = await run(
    target.docker,
    [
      'run', '--rm', '-i', '--network', 'none', '--entrypoint', '/bin/sh',
      ...mount('compose/hermes/bootstrap-api-profile.sh', '/bootstrap/bootstrap-api-profile.sh'),
      ...mount('compose/hermes/profile_config.py', '/bootstrap/profile_config.py'),
      ...mount('scripts/lib/addon_manifest.py', '/bootstrap/addon_manifest.py'),
      ...optional,
      ...mount('addons', '/bootstrap/addons'),
      image.stdout.trim(),
      '-c', SCRIPT,
    ],
    JSON.stringify({ mcp_servers: servers })
  );
  const last = out.stdout.trim().split('\n').at(-1) ?? '';
  if (out.code !== 0 || !last.startsWith('{')) {
    throw new Error(`the fence run exited ${out.code}: ${out.stderr.trim().split('\n').slice(-3).join(' | ')}`);
  }
  const config = JSON.parse(last) as { platform_toolsets?: { cron?: unknown } };
  return { cron: config.platform_toolsets?.cron, log: out.stderr };
}

const caldav = (slug: string, cronFence: 'fenced' | 'allowed') =>
  calendarMcpEntry({ slug, url: 'https://caldav.example.com/', username: 'sam@example.com', access: 'read', cronFence, readTools: false });

describe.skipIf(!probe.ok)(`calendar entries' cron_fence mark${probe.ok ? '' : skipNote(probe)}`, () => {
  const target = (probe.ok ? probe.target : null) as StackTarget;

  it('keeps calendar-mac and a fenced CalDAV entry out of cron and lets an allowed one in', async () => {
    const { cron, log } = await fence(target, {
      [HERMES_BRIDGE_SERVER_KEY]: { url: 'http://host.docker.internal:47001/mcp' },
      'calendar-mac': macCalendarMcpEntry({ mcpPort: 47001, access: 'read', readTools: false }),
      'calendar-personal': caldav('personal', 'allowed'),
      'calendar-work': caldav('work', 'fenced'),
    });
    expect(Array.isArray(cron)).toBe(true);
    const list = cron as string[];
    // R2: the unmarked bridge stays on the list, calendar-mac doesn't.
    expect(list).toContain(HERMES_BRIDGE_SERVER_KEY);
    expect(list).not.toContain('calendar-mac');
    // R3: allowed at caldav-mcp's address goes on, because the CalDAV add-on opts in.
    expect(list).toContain('calendar-personal');
    expect(list).not.toContain('calendar-work');
    expect(log).toContain(`calendar-personal on ${PROFILE} is not fenced from cron: cron_fence: allowed`);
    expect(log).not.toMatch(/WARNING: cron_fence/);
  }, 180_000);

  it('fences a CalDAV entry without the mark, as before v0.3.20', async () => {
    const { ['cron_fence']: _mark, ...unmarked } = caldav('personal', 'fenced');
    const { cron } = await fence(target, {
      [HERMES_BRIDGE_SERVER_KEY]: { url: 'http://host.docker.internal:47001/mcp' },
      'calendar-personal': unmarked,
    });
    expect(cron as string[]).not.toContain('calendar-personal');
  }, 180_000);
});
