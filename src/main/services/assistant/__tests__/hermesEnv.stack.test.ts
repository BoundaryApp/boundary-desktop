/**
 * Stack contract: how Hermes reads and writes a profile `.env` (`agent/secret_scope.py`
 * `_parse_env_text`, `hermes_cli/config.py` `_quote_env_value`), which Boundary's Hermes dialect
 * in `stackEnv.ts` mirrors. Runs only under `bun run test:stack`.
 *
 * Sends the made-up texts and values in `hermesEnvCases.ts` to the running Hermes and checks it
 * gives the answers recorded there, which `stackEnv.test.ts` holds Boundary's dialect to. A
 * failure here means Hermes changed how it reads `.env`: update the cases from its answers and
 * the dialect to match. Nothing on disk is read.
 */
import { describe, expect, it } from 'vitest';
import { HERMES_ENV_CASES, HERMES_ENV_QUOTED } from './hermesEnvCases';
import { probeStack, pythonJsonInHermes, skipNote, type StackTarget } from './stackHarness';

const probe = await probeStack();

interface Answers {
  envs: Array<Record<string, string>>;
  written: string[];
  readBack: Array<string | null>;
  error?: string;
}

const PROGRAM = `
import json, sys
sys.path.insert(0, "/opt/hermes")
texts = json.loads(${JSON.stringify(JSON.stringify(HERMES_ENV_CASES.map((c) => c.text)))})
values = json.loads(${JSON.stringify(JSON.stringify(HERMES_ENV_QUOTED.map((c) => c.value)))})
out = {"envs": [], "written": [], "readBack": []}
try:
    from agent.secret_scope import _parse_env_text
    from hermes_cli.config import _quote_env_value
    out["envs"] = [_parse_env_text(text) for text in texts]
    out["written"] = [_quote_env_value(value) for value in values]
    out["readBack"] = [_parse_env_text("K=" + w + "\\n").get("K") for w in out["written"]]
except (Exception, SystemExit) as exc:
    out["error"] = type(exc).__name__
print(json.dumps(out))
`;

describe.skipIf(!probe.ok)(`Hermes .env dialect${probe.ok ? '' : skipNote(probe)}`, () => {
  const target = (probe.ok ? probe.target : null) as StackTarget;

  it('reads and writes .env as Boundary’s Hermes dialect expects', async () => {
    const out = await pythonJsonInHermes<Answers>(target, PROGRAM);
    expect(out.error).toBeUndefined();
    expect(out.envs).toEqual(HERMES_ENV_CASES.map((c) => c.env));
    expect(out.written).toEqual(HERMES_ENV_QUOTED.map((c) => c.written));
    expect(out.readBack).toEqual(HERMES_ENV_QUOTED.map((c) => c.value));
  });
});
