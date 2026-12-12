/**
 * Stack contract: the boundary-app skill loads as a pinned skill (ADR 0075). Runs only under
 * `bun run test:stack`.
 *
 * In a temporary Hermes home under the container's /tmp (removed afterwards), Boundary writes the
 * skill with `syncAppRulesSkill` and the default profile's and one agent's config with the
 * settings program, as a settings apply does. Hermes's own `build_auto_load_prompt` then reports
 * which pinned skills it loaded for each profile home. Only those names are printed, never prompt
 * text, and nothing is written to the stack's data folder or read from a session.
 *
 * The temporary home stands in for `/opt/data`, so the skills folder Boundary names
 * (`APP_RULES_SKILL_DIR`) is moved under it the same way.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { __test } from '../AssistantStackService';
import {
  buildHermesConfigApplyInput,
  HERMES_CONFIG_APPLY_ARGS,
  parseHermesConfigApplyOutput,
  planHermesProfileWrites,
  type DesiredHermesProfile,
} from '../hermesConfigApply';
import { APP_RULES_SKILL_DIR, APP_RULES_SKILL_NAME, syncAppRulesSkill } from '../hermes/appRulesSkill';
import { HERMES_HOME_REL } from '../hermes/hermesProfilePaths';
import type { StackFiles } from '../../stackHost/types';
import { execInHermes, probeStack, pythonJsonInHermes, skipNote, type StackTarget } from './stackHarness';

const probe = await probeStack();

const AGENT = 'contract-souls';
const TEMP_PREFIX = '/tmp/boundary-app-rules.';
/** Where the stack mounts data/hermes in the container. */
const CONTAINER_HOME = '/opt/data';

/** The `data` location's `hermes/` files, in the temporary home. Only what the sync uses. */
function containerFiles(target: StackTarget, home: string): StackFiles {
  const at = (rel: string) => {
    if (!rel.startsWith(`${HERMES_HOME_REL}/`)) throw new Error(`outside the Hermes home: ${rel}`);
    return `${home}/${rel.slice(HERMES_HOME_REL.length + 1)}`;
  };
  return {
    async readText(_location, rel) {
      const out = await execInHermes(target, ['sh', '-c', 'cat "$1" 2>/dev/null || exit 3', 'sh', at(rel)]);
      if (out.code === 3) return null;
      if (out.code !== 0) throw new Error(out.stderr.trim());
      return out.stdout;
    },
    async writeText(_location, rel, contents) {
      const out = await execInHermes(target, ['sh', '-c', 'mkdir -p "$(dirname "$1")" && cat > "$1"', 'sh', at(rel)], {
        input: contents,
      });
      if (out.code !== 0) throw new Error(out.stderr.trim());
    },
  } as Partial<StackFiles> as StackFiles;
}

const LOADED_PROGRAM = (homes: string[]) => `
import json, sys
from pathlib import Path
sys.path.insert(0, "/opt/hermes")
from agent.skill_commands import build_auto_load_prompt
out = {}
for home in json.loads(${JSON.stringify(JSON.stringify(homes))}):
    _prompt, loaded, missing = build_auto_load_prompt(home_override=Path(home))
    out[home] = {"loaded": loaded, "missing": missing}
print(json.dumps(out))
`;

describe.skipIf(!probe.ok)(`The boundary-app skill loads for Boundary's profiles${skipNote(probe)}`, () => {
  const target = (probe.ok ? probe.target : null) as StackTarget;
  let home = '';

  beforeAll(async () => {
    const made = await execInHermes(target, ['mktemp', '-d', `${TEMP_PREFIX}XXXXXX`]);
    home = made.stdout.trim();
    if (made.code !== 0 || !home.startsWith(TEMP_PREFIX)) {
      throw new Error(`couldn't make a temporary Hermes home in ${target.container}: ${made.stderr.trim()}`);
    }
    const dirs = await execInHermes(target, ['mkdir', '-p', `${home}/profiles/${AGENT}`]);
    if (dirs.code !== 0) throw new Error(`mkdir failed: ${dirs.stderr.trim()}`);
  });

  afterAll(async () => {
    if (home.startsWith(TEMP_PREFIX)) await execInHermes(target, ['rm', '-rf', '--', home]);
  });

  it('pins boundary-app on the default profile and an agent, and Hermes loads it for both', async () => {
    expect(APP_RULES_SKILL_DIR.startsWith(`${CONTAINER_HOME}/`)).toBe(true);
    const skillDir = `${home}${APP_RULES_SKILL_DIR.slice(CONTAINER_HOME.length)}`;

    const synced = await syncAppRulesSkill(containerFiles(target, home));
    expect(synced.written).toBe(true);

    const desired: DesiredHermesProfile[] = __test
      .desiredHermesConfig({ profiles: ['', AGENT], agents: [AGENT], limits: null, defaultConfig: null, bridge: null })
      .map((p) => ({
        ...p,
        listIncludes: (p.listIncludes ?? []).map(
          ([key, value]): [string, string] => [key, value === APP_RULES_SKILL_DIR ? skillDir : value]
        ),
      }));
    const writes = desired.map((want) => planHermesProfileWrites(want, {}));
    const pythonArgs = HERMES_CONFIG_APPLY_ARGS.slice(HERMES_CONFIG_APPLY_ARGS.indexOf('python3'));
    const run = await execInHermes(target, pythonArgs, {
      input: buildHermesConfigApplyInput(writes),
      env: { HERMES_HOME: home },
    });
    expect(run.code).toBe(0);
    expect(parseHermesConfigApplyOutput(run.stdout)).not.toBeNull();

    const agentHome = `${home}/profiles/${AGENT}`;
    const result = await pythonJsonInHermes<Record<string, { loaded: string[]; missing: string[] }>>(
      target,
      LOADED_PROGRAM([home, agentHome]),
      { env: { HERMES_HOME: home } }
    );
    expect(result[home]).toEqual({ loaded: [APP_RULES_SKILL_NAME], missing: [] });
    expect(result[agentHome]).toEqual({ loaded: [APP_RULES_SKILL_NAME], missing: [] });
  });
});
