/**
 * Stack contract: the Hermes `config.yaml` keys Boundary writes, and the settings program that
 * writes them (ADR 0031 §1). Runs only under `bun run test:stack`.
 *
 * The keys come from Boundary's own builders (desiredHermesConfig with every input set, and the
 * calendar entry), so a new key is checked without editing this file. Hermes's
 * `_validate_config_key` and its wrong-prefix check run read-only in the Hermes container.
 *
 * The settings program runs in the container against a temporary Hermes home under the
 * container's /tmp, which is removed afterwards. Nothing is written to the stack's data folder.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadYaml } from '../../loadYaml';
import { HERMES_BRIDGE_SERVER_KEY, HERMES_PINNED_TOOLS_KEY, HERMES_SAVE_TOOL_NAME } from '../../hostBridge/hermesProvision';
import { setHostBridgeBrowserSettings } from '../../hostBridge/hostBridgeStore';
import { __test } from '../AssistantStackService';
import { AGENT_MCP_SERVERS } from '../hermesAgentMcpServers';
import { calendarServerName } from '../calendar/calendarModel';
import {
  buildHermesConfigApplyInput,
  hasHermesWrites,
  HERMES_CONFIG_APPLY_ARGS,
  hermesEnvRefNames,
  parseHermesConfigApplyOutput,
  planHermesProfileWrites,
  type DesiredHermesProfile,
} from '../hermesConfigApply';
import { BOUNDARY_PLATFORM_HINT, BOUNDARY_PLATFORM_HINT_KEY } from '../hermesPlatformHint';
import { HERMES_ROUTER_SESSION_HEADER } from '../../inference/inferenceRouterService';
import { parseHermesEnv } from '../stackEnv';
import { execInHermes, probeStack, pythonJsonInHermes, skipNote, type StackTarget } from './stackHarness';

const probe = await probeStack();

const AGENT = 'contract-agent';
const REFUSED_PROFILE = 'contract-refused';
/** The nested form Hermes refuses with sys.exit(1); Boundary wrote it before the fix. */
const REFUSED_KEY = 'agent.platform_hints.boundary';

/** What Boundary writes into the default profile and one agent, with every input present. */
function desiredWithEverything(): DesiredHermesProfile[] {
  // Boundary's browser on, so `browser.cdp_url` is part of the plan.
  setHostBridgeBrowserSettings({ enabled: true, blocked: null, allowed: [] });
  return __test.desiredHermesConfig({
    profiles: ['', AGENT],
    agents: [AGENT],
    modelId: 'contract-model',
    limits: { staleTimeoutS: 180, maxTokens: 4096, contextLength: 32768 },
    defaultConfig: {
      mcp_servers: Object.fromEntries(
        AGENT_MCP_SERVERS.map((name) => [name, { url: `http://${name}.invalid/mcp` }])
      ),
    },
    bridge: { mcpPort: 47001, browserPort: 47002, mcpToken: 'contract-mcp', browserToken: 'contract-browser' },
    // An inference chain, so the router's provider entry is part of the plan (ADR 0033).
    routed: true,
    // An agent with the Mac's calendars, so the calendar-mac url is part of the plan.
    macCalendarProfiles: new Set([AGENT]),
  });
}

/** Every key Boundary writes: the settings plan plus the calendar entry (calendarService grant). */
function keysBoundaryWrites(): string[] {
  const keys = new Set<string>();
  for (const profile of desiredWithEverything()) {
    for (const [key] of [
      ...profile.set,
      ...(profile.setIfUnset ?? []),
      ...(profile.entries ?? []),
      ...(profile.listIncludes ?? []),
    ]) {
      keys.add(key);
    }
    if (profile.browserCdpUrl !== undefined) keys.add('browser.cdp_url');
  }
  keys.add(`mcp_servers.${calendarServerName('contract')}`);
  return [...keys].sort();
}

interface KeyVerdict {
  key: string;
  known: boolean;
  suggestion: string | null;
  refused: boolean;
}

const VALIDATE_PROGRAM = (keys: string[]) => `
import json, sys
sys.path.insert(0, "/opt/hermes")
from hermes_cli.config import _validate_config_key, _is_wrong_prefix_suggestion
out = []
for key in json.loads(${JSON.stringify(JSON.stringify(keys))}):
    known, suggestion = _validate_config_key(key)
    refused = (not known) and _is_wrong_prefix_suggestion(key, suggestion)
    out.append({"key": key, "known": bool(known), "suggestion": suggestion, "refused": bool(refused)})
print(json.dumps(out))
`;

const OTHER_BRIDGE_TOOL = `mcp__${HERMES_BRIDGE_SERVER_KEY}__pick_files`;

const TEMP_PREFIX = '/tmp/boundary-stack-contract.';

/** Runs one turn against a server that records the header and streams "ok". Prints one JSON line. */
const REAL_TURN_PROGRAM = `
import json, os, sys, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
sys.path.insert(0, "/opt/hermes")
seen = []
def chunk(delta, finish):
    return "data: " + json.dumps({"id": "x", "object": "chat.completion.chunk", "created": 1, "model": "contract-model",
        "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}) + "\\n\\n"
class Model(BaseHTTPRequestHandler):
    def log_message(self, *args): pass
    def do_GET(self):
        body = json.dumps({"object": "list", "data": [{"id": "contract-model", "object": "model", "context_length": 128000}]}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def do_POST(self):
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        seen.append(self.headers.get("${HERMES_ROUTER_SESSION_HEADER}"))
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        self.wfile.write((chunk({"role": "assistant", "content": "ok"}, None) + chunk({}, "stop") + "data: [DONE]\\n\\n").encode())
server = ThreadingHTTPServer(("127.0.0.1", 0), Model)
threading.Thread(target=server.serve_forever, daemon=True).start()
base = "http://127.0.0.1:%d/v1" % server.server_address[1]
turn_home = os.path.join(os.environ["HERMES_HOME"], "turn")
os.makedirs(turn_home)
os.environ["HERMES_HOME"] = turn_home
with open(os.path.join(turn_home, "config.yaml"), "w") as config:
    json.dump({"model": {"default": "contract-model", "base_url": base, "provider": "custom", "context_length": 128000},
        "providers": {"boundary-chain": {"base_url": base, "session_affinity_header": "${HERMES_ROUTER_SESSION_HEADER}"}}}, config)
try:
    from run_agent import AIAgent
    agent = AIAgent(model="contract-model", base_url=base, api_key="x", provider="custom", session_id="contract-root",
        quiet_mode=True, enabled_toolsets=[], skip_context_files=True, skip_memory=True)
    result = agent.run_conversation("hi")
    print(json.dumps({"seen": seen, "reply": (result or {}).get("final_response")}))
except (Exception, SystemExit) as error:
    print(json.dumps({"seen": seen, "error": repr(error)}))
sys.stdout.flush()
os._exit(0)
`;

describe.skipIf(!probe.ok)(`Hermes config.yaml keys and the settings program${skipNote(probe)}`, () => {
  const target = (probe.ok ? probe.target : null) as StackTarget;
  let home = '';

  beforeAll(async () => {
    const made = await execInHermes(target, ['mktemp', '-d', `${TEMP_PREFIX}XXXXXX`]);
    home = made.stdout.trim();
    if (made.code !== 0 || !home.startsWith(TEMP_PREFIX)) {
      throw new Error(`couldn't make a temporary Hermes home in ${target.container}: ${made.stderr.trim()}`);
    }
    const dirs = await execInHermes(target, [
      'mkdir',
      '-p',
      `${home}/profiles/${AGENT}`,
      `${home}/profiles/${REFUSED_PROFILE}`,
    ]);
    if (dirs.code !== 0) throw new Error(`mkdir failed: ${dirs.stderr.trim()}`);
  });

  afterAll(async () => {
    if (home.startsWith(TEMP_PREFIX)) await execInHermes(target, ['rm', '-rf', '--', home]);
  });

  it('Hermes knows every key Boundary writes, and refuses the nested platform hint', async () => {
    const keys = keysBoundaryWrites();
    expect(keys).toContain(BOUNDARY_PLATFORM_HINT_KEY);
    // Agent profiles get the stack's skills folder for write-in-voice (ADR 0056 §9).
    expect(keys).toContain('skills.external_dirs');
    // The skill write gate (CR 0055).
    expect(keys).toContain('skills.write_approval');
    // The calendar-mac entry's url and its settings for a server the app hosts.
    expect(keys).toEqual(
      expect.arrayContaining(
        ['url', 'keepalive_interval', 'parked_retry_interval'].map(
          (key) => `mcp_servers.calendar-mac.${key}`
        )
      )
    );
    const verdicts = await pythonJsonInHermes<KeyVerdict[]>(target, VALIDATE_PROGRAM([...keys, REFUSED_KEY]), {
      env: { HERMES_HOME: home },
    });
    const byKey = new Map(verdicts.map((v) => [v.key, v]));
    // The control: the check can see a refusal.
    expect(byKey.get(REFUSED_KEY)).toMatchObject({ known: false, refused: true });
    // The stack's overlay adds the pinned tools key, so Hermes's validator doesn't know it; the
    // case for the pinned Save tool checks that key's effect.
    expect(verdicts.filter((v) => keys.includes(v.key) && !v.known).map((v) => v.key)).toEqual([HERMES_PINNED_TOOLS_KEY]);
  });

  it('the settings program writes every profile, reports a refused key as a result line, and exits 0', async () => {
    const desired = desiredWithEverything();
    const refusedProfile: DesiredHermesProfile = {
      profile: REFUSED_PROFILE,
      set: [
        ['agent.max_turns', '12'],
        [REFUSED_KEY, 'contract hint'],
        // After the refused key: still written.
        [BOUNDARY_PLATFORM_HINT_KEY, 'contract hint'],
      ],
    };
    const writes = [...desired, refusedProfile].map((want) => planHermesProfileWrites(want, {}));
    const pythonArgs = HERMES_CONFIG_APPLY_ARGS.slice(HERMES_CONFIG_APPLY_ARGS.indexOf('python3'));
    const run = await execInHermes(target, pythonArgs, {
      input: buildHermesConfigApplyInput(writes),
      env: { HERMES_HOME: home },
    });

    expect(run.code).toBe(0);
    const results = parseHermesConfigApplyOutput(run.stdout);
    expect(results).not.toBeNull();
    const byProfile = new Map(results!.map((r) => [r.profile, r]));
    for (const w of writes.slice(0, desired.length)) {
      expect(byProfile.get(w.profile)).toEqual({
        profile: w.profile,
        written: w.set.length + w.entries.length,
      });
    }
    expect(byProfile.get(REFUSED_PROFILE)).toEqual({
      profile: REFUSED_PROFILE,
      written: 2,
      error: 'SystemExit',
      key: REFUSED_KEY,
    });

    // Read back what Hermes stored: Boundary's own plan against it finds nothing left to write.
    for (const want of desired) {
      const dir = want.profile ? `${home}/profiles/${want.profile}` : home;
      const cat = await execInHermes(target, ['cat', `${dir}/config.yaml`]);
      expect(cat.code).toBe(0);
      const stored = loadYaml(cat.stdout) as Record<string, unknown>;
      expect(stored.platform_hints).toEqual({ boundary: BOUNDARY_PLATFORM_HINT });
      // Hermes keeps `model.api_key` as a reference to the profile's `.env`
      // (hermes_cli/config_secret_refs.py), so the plan reads `.env` as writeHermesConfig does.
      expect(hermesEnvRefNames(want, stored)).toEqual(['HERMES_MODEL_API_KEY']);
      const envCat = await execInHermes(target, ['cat', `${dir}/.env`]);
      expect(envCat.code).toBe(0);
      expect(hasHermesWrites(planHermesProfileWrites(want, stored, parseHermesEnv(envCat.stdout)))).toBe(false);
    }
    const refusedCat = await execInHermes(target, ['cat', `${home}/profiles/${REFUSED_PROFILE}/config.yaml`]);
    const refusedStored = loadYaml(refusedCat.stdout) as {
      agent?: Record<string, unknown>;
      platform_hints?: Record<string, unknown>;
    };
    expect(refusedStored.agent?.max_turns).toBe(12);
    expect(refusedStored.agent).not.toHaveProperty('platform_hints');
    expect(refusedStored.platform_hints).toEqual({ boundary: 'contract hint' });
  });

  // Uses the profiles the settings program wrote in the case above. A stand-in `boundary` server's
  // tools are registered in this process only.
  it('Hermes lists the pinned Save tool directly and defers the bridge’s other tools', async () => {
    const deferred = (dir: string) =>
      pythonJsonInHermes<Record<string, boolean>>(
        target,
        `
import json, sys
sys.path.insert(0, "/opt/hermes")
from tools.registry import registry
from tools import schemas
names = ${JSON.stringify([HERMES_SAVE_TOOL_NAME, OTHER_BRIDGE_TOOL])}
for name in names:
    registry.register(name=name, toolset="mcp-boundary", handler=lambda *a, **k: "",
        schema={"name": name, "description": "Contract tool.", "parameters": {"type": "object", "properties": {}}})
listed = {tool["function"]["name"] for tool in schemas.get_tool_definitions(quiet_mode=True)}
print(json.dumps({name: name not in listed for name in names}))
`,
        { env: { HERMES_HOME: dir } }
      );
    for (const dir of [home, `${home}/profiles/${AGENT}`]) {
      expect(await deferred(dir)).toEqual({ [HERMES_SAVE_TOOL_NAME]: false, [OTHER_BRIDGE_TOOL]: true });
    }
  });

  // Uses the profiles the settings program wrote in the case above. Hermes's browser tools read
  // `browser.cdp_url` through `browser_cfg` → `load_user_config_effective`, which expands `${VAR}`
  // from the profile's secret scope (`_env_ref_lookup`), so each profile gets its own token. Since
  // v1.0.0 the reader lives in `browser/session_cdp.py` (was `tools/browser_session_cdp.py`).
  it('Hermes expands the browser token reference in browser.cdp_url from the profile’s own .env', async () => {
    const tokens: Record<string, string> = { '': 'contract-default-token', [AGENT]: 'contract-agent-token' };
    for (const [profile, token] of Object.entries(tokens)) {
      const dir = profile ? `${home}/profiles/${profile}` : home;
      const wrote = await execInHermes(target, ['sh', '-c', 'cat > "$1/.env"', 'sh', dir], {
        input: `BOUNDARY_BROWSER_TOKEN=${token}\n`,
      });
      expect(wrote.code).toBe(0);
    }
    const read = (dir: string) =>
      pythonJsonInHermes<{ url?: string; error?: string }>(
        target,
        `
import json, os, sys
from pathlib import Path
sys.path.insert(0, "/opt/hermes")
os.environ.pop("BOUNDARY_BROWSER_TOKEN", None)
try:
    from agent.secret_scope import build_profile_secret_scope, set_secret_scope
    home = Path(os.environ["HERMES_HOME"])
    set_secret_scope(build_profile_secret_scope(home), profile_home=str(home))
    from browser.session_cdp import get_cdp_override_raw
    print(json.dumps({"url": get_cdp_override_raw()}))
except (Exception, SystemExit) as error:
    print(json.dumps({"error": repr(error)}))
`,
        { env: { HERMES_HOME: dir } }
      );
    const base = 'ws://host.docker.internal:47002/devtools/browser/boundary?token=';
    expect(await read(home)).toEqual({ url: `${base}contract-default-token` });
    expect(await read(`${home}/profiles/${AGENT}`)).toEqual({ url: `${base}contract-agent-token` });
    // The control: with no token in the profile's .env the reference stays as written, so the
    // relay refuses it rather than another profile's token reaching it.
    await execInHermes(target, ['rm', '-f', `${home}/profiles/${AGENT}/.env`]);
    expect(await read(`${home}/profiles/${AGENT}`)).toEqual({ url: `${base}\${BOUNDARY_BROWSER_TOKEN}` });
  });

  // Uses the default profile the settings program wrote in the case above.
  it('Hermes sends the router session header on the llm-proxy route (ADR 0033 §7)', async () => {
    const out = await pythonJsonInHermes<{ baseUrl: string; header: string }>(
      target,
      `
import json, sys
sys.path.insert(0, "/opt/hermes")
from hermes_cli.config import load_config
from hermes_cli.config_providers import get_custom_provider_session_affinity_header
cfg = load_config()
base = cfg["model"]["base_url"]
print(json.dumps({"baseUrl": base, "header": get_custom_provider_session_affinity_header(base, config=cfg)}))
`,
      { env: { HERMES_HOME: home } }
    );
    expect(out).toEqual({ baseUrl: 'http://llm-proxy:4000/v1', header: HERMES_ROUTER_SESSION_HEADER });
  });

  // A real AIAgent turn against a fake model server in the container, in a temporary Hermes home.
  it('a real turn carries the session id in the router session header (ADR 0033 §7)', async () => {
    const out = await pythonJsonInHermes<{ seen: Array<string | null>; reply?: string; error?: string }>(
      target,
      REAL_TURN_PROGRAM,
      { env: { HERMES_HOME: home } }
    );
    expect(out.error).toBeUndefined();
    expect(out.reply).toBe('ok');
    expect(out.seen.length).toBeGreaterThan(0);
    expect(new Set(out.seen)).toEqual(new Set(['contract-root']));
  });
});
