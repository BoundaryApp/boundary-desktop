/**
 * Stack contract: with `skills.write_approval` on, Hermes stages a skill write and
 * `/skills approve|reject <id>` through `command.dispatch` saves or drops it (CR 0055). Runs only
 * under `bun run test:stack`.
 *
 * In a temporary Hermes home under the container's /tmp (removed afterwards), Boundary writes the
 * default profile's config with the settings program, as a settings apply does. One Python
 * process with HERMES_HOME set there calls `skill_manage` with a batch, then the gateway's own
 * `command.dispatch` handler in-process (not over the socket; the in-app check covers that). Only
 * booleans are printed. Nothing is written to the stack's data folder or read from a session.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { __test } from '../AssistantStackService';
import {
  buildHermesConfigApplyInput,
  HERMES_CONFIG_APPLY_ARGS,
  parseHermesConfigApplyOutput,
  planHermesProfileWrites,
} from '../hermesConfigApply';
import { parsePendingSkillWrites, pendingSkillDiff, skillWriteOutcome } from '../../../../shared/skillWrites';
import { execInHermes, probeStack, pythonJsonInHermes, skipNote, type StackTarget } from './stackHarness';

const probe = await probeStack();

const TEMP_PREFIX = '/tmp/boundary-skill-writes.';

const REVIEW_PROGRAM = `
import json, os, sys
from pathlib import Path
sys.path.insert(0, "/opt/hermes")
home = Path(os.environ["HERMES_HOME"])
from tools.skill_manager_tool import skill_manage
from tools.skills_tool import skills_list
import tui_gateway.server as server
import tui_gateway.methods_tools  # registers command.dispatch
dispatch = server._methods["command.dispatch"]

def listed(name):
    return name in skills_list()

def on_disk(name):
    return (home / "skills").exists() and any(p.is_dir() for p in (home / "skills").rglob(name))

def stage(name):
    out = json.loads(skill_manage(action="", name=name, operations=[
        {"action": "create", "name": name,
         "content": "---\\nname: " + name + "\\ndescription: Contract check\\n---\\nBody\\n"},
        {"action": "write_file", "name": name, "file_path": "references/a.md", "file_content": "A"},
    ]))
    return out.get("staged") is True, out.get("pending_id") or ""

def answer(rid, arg):
    return ((dispatch(rid, {"name": "skills", "arg": arg}).get("result") or {}).get("output") or "")

out = {}
staged, pid = stage("contract-save")
out["staged"] = staged
out["pendingFile"] = (home / "pending" / "skills" / (pid + ".json")).exists()
out["listedBefore"] = listed("contract-save")
out["approved"] = answer(1, "approve " + pid).startswith("Approved 1 ")
out["listedAfter"] = listed("contract-save")
out["onDiskAfter"] = on_disk("contract-save")

staged, pid = stage("contract-reject")
out["rejected"] = answer(2, "reject " + pid).startswith("Rejected pending skills write")
out["rejectedListed"] = listed("contract-reject") or on_disk("contract-reject")
out["rejectedPendingFile"] = (home / "pending" / "skills" / (pid + ".json")).exists()
out["goneAfter"] = answer(3, "approve " + pid).startswith("No pending skills write")
# Importing the gateway server points sys.stdout at stderr (stdout carries its JSON-RPC).
os.write(1, (json.dumps(out) + "\\n").encode())
`;

// Recovery (CR 0055): writes staged in the launch home and in a named profile's, read back the
// way main reads them after a restart, with no session: `/skills pending` and `/skills diff <id>`,
// each scoped by command.dispatch's `profile`. Prints Hermes's replies, which hold only the
// synthetic skills below.
const RECOVER_PROGRAM = `
import json, os, sys
from pathlib import Path
sys.path.insert(0, "/opt/hermes")
home = Path(os.environ["HERMES_HOME"])
profile = home / "profiles" / "contract"
profile.mkdir(parents=True)
for h in (home, profile):
    (h / "config.yaml").write_text("skills:\\n  write_approval: true\\n")
import hermes_constants as hc
from tools.skill_manager_tool import skill_manage
import tui_gateway.server as server
import tui_gateway.methods_tools  # registers command.dispatch
dispatch = server._methods["command.dispatch"]

def cmd(rid, arg, profile_name=None):
    params = {"name": "skills", "arg": arg}
    if profile_name:
        params["profile"] = profile_name
    return ((dispatch(rid, params).get("result") or {}).get("output") or "")

def stage(name, extra=()):
    ops = [{"action": "create", "name": name,
            "content": "---\\nname: " + name + "\\ndescription: Recovery check\\n---\\nBody of " + name + "\\n"}]
    ops.extend(extra)
    return json.loads(skill_manage(action="", name=name, operations=ops)).get("pending_id") or ""

out = {"emptyPending": cmd(1, "pending")}
out["launchIds"] = [stage("recover-one"),
                    stage("recover-two", [{"action": "write_file", "name": "recover-two",
                                           "file_path": "references/a.md", "file_content": "Line A"}])]
token = hc.set_hermes_home_override(str(profile))
try:
    out["profileId"] = stage("recover-three")
finally:
    hc.reset_hermes_home_override(token)
out["launchPending"] = cmd(2, "pending")
out["profilePending"] = cmd(3, "pending", "contract")
out["diffTwo"] = cmd(4, "diff " + out["launchIds"][1])
out["diffThreeInProfile"] = cmd(5, "diff " + out["profileId"], "contract")
out["diffThreeInLaunch"] = cmd(6, "diff " + out["profileId"])
out["rejectThree"] = cmd(7, "reject " + out["profileId"], "contract")
out["profilePendingAfter"] = cmd(8, "pending", "contract")
# Importing the gateway server points sys.stdout at stderr (stdout carries its JSON-RPC).
os.write(1, (json.dumps(out) + "\\n").encode())
`;

interface RecoverResult {
  emptyPending: string;
  launchIds: string[];
  profileId: string;
  launchPending: string;
  profilePending: string;
  diffTwo: string;
  diffThreeInProfile: string;
  diffThreeInLaunch: string;
  rejectThree: string;
  profilePendingAfter: string;
}

describe.skipIf(!probe.ok)(`Skill writes wait for the owner's review${skipNote(probe)}`, () => {
  const target = (probe.ok ? probe.target : null) as StackTarget;
  let home = '';

  beforeAll(async () => {
    const made = await execInHermes(target, ['mktemp', '-d', `${TEMP_PREFIX}XXXXXX`]);
    home = made.stdout.trim();
    if (made.code !== 0 || !home.startsWith(TEMP_PREFIX)) {
      throw new Error(`couldn't make a temporary Hermes home in ${target.container}: ${made.stderr.trim()}`);
    }
  });

  afterAll(async () => {
    if (home.startsWith(TEMP_PREFIX)) await execInHermes(target, ['rm', '-rf', '--', home]);
  });

  it('stages a write, saves it on approve and drops it on reject', async () => {
    const desired = __test.desiredHermesConfig({
      profiles: [''],
      agents: [],
      limits: null,
      defaultConfig: null,
      bridge: null,
    });
    const writes = desired.map((want) => planHermesProfileWrites(want, {}));
    expect(writes[0].set).toContainEqual(['skills.write_approval', 'true']);
    const pythonArgs = HERMES_CONFIG_APPLY_ARGS.slice(HERMES_CONFIG_APPLY_ARGS.indexOf('python3'));
    const run = await execInHermes(target, pythonArgs, {
      input: buildHermesConfigApplyInput(writes),
      env: { HERMES_HOME: home },
    });
    expect(run.code).toBe(0);
    expect(parseHermesConfigApplyOutput(run.stdout)).not.toBeNull();

    const result = await pythonJsonInHermes<Record<string, boolean>>(target, REVIEW_PROGRAM, {
      env: { HERMES_HOME: home },
    });
    expect(result).toEqual({
      staged: true,
      pendingFile: true,
      listedBefore: false,
      approved: true,
      listedAfter: true,
      onDiskAfter: true,
      rejected: true,
      rejectedListed: false,
      rejectedPendingFile: false,
      goneAfter: true,
    });
  });

  it('lists and diffs staged writes per profile, with no session, as main reads them', async () => {
    const recoverHome = `${home}/recover`;
    expect((await execInHermes(target, ['mkdir', '-p', recoverHome])).code).toBe(0);
    const r = await pythonJsonInHermes<RecoverResult>(target, RECOVER_PROGRAM, { env: { HERMES_HOME: recoverHome } });

    expect(parsePendingSkillWrites(r.emptyPending)).toEqual([]);
    expect(parsePendingSkillWrites(r.launchPending)).toEqual([
      { pendingId: r.launchIds[0], summary: 'batch(1 ops: create) on recover-one', background: false },
      { pendingId: r.launchIds[1], summary: 'batch(2 ops: create, write_file) on recover-two', background: false },
    ]);
    expect(parsePendingSkillWrites(r.profilePending)?.map((line) => line.pendingId)).toEqual([r.profileId]);

    const two = pendingSkillDiff(r.diffTwo);
    expect(two).toContain('Body of recover-two');
    expect(two).toContain('+Line A');
    expect(two).not.toContain('# Pending skill write');
    expect(pendingSkillDiff(r.diffThreeInProfile)).toContain('Body of recover-three');
    expect(pendingSkillDiff(r.diffThreeInLaunch)).toBeNull();

    expect(skillWriteOutcome('reject', r.rejectThree)).toBe('discarded');
    expect(parsePendingSkillWrites(r.profilePendingAfter)).toEqual([]);
  });
});
