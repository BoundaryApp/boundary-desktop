/**
 * Stack contract: a skill's key reaches the user through the `secret` server request, never the
 * model. Runs only under `bun run test:stack`.
 *
 * A program in the Hermes container drives the dashboard socket's dispatcher (`tui_gateway.server`,
 * the code behind `/api/ws`) with `session.create` and `prompt.submit`. A fake model in the same
 * process calls `skill_view` on a skill that declares a required environment variable. The
 * program records each frame the gateway writes to its client and answers the `secret` request
 * with the answer Boundary's own `respondToCredentialRequest` builds. Boundary's
 * `parkCredentialRequest` then reads the frame Hermes actually sent.
 *
 * Checked: the request carries the variable name and the skill's prompt; Boundary keeps an answered
 * key bound to its host and answers with a placeholder (ADR 0082), which Hermes saves to the
 * profile `.env` and passes through to the agent's tools; the answer never holds the key and no
 * model request holds the placeholder; a skip saves nothing. Boundary's key store and `keys.env`
 * are the suite's in-memory store and temp folder, not the app's. The program runs in a temporary Hermes home under the
 * container's /tmp, removed afterwards. Nothing is written to the stack's data folder, and the
 * live gateway isn't contacted.
 */
import os from 'node:os';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { integrationKeysDir } from '../../../integrationKeys/integrationKeysFile';
import { syncIntegrationKeys } from '../../../integrationKeys/integrationKeysService';
import { integrationKeyBindings, removeIntegrationKey } from '../../../integrationKeys/integrationKeyStore';
import type { ServerRequest } from '../vendor/json-rpc-channel';
import {
  clearParkedCredentialRequests,
  parkCredentialRequest,
  respondToCredentialRequest,
} from '../hermesCredentialRequests';
import { probeStack, pythonJsonInHermes, skipNote, type StackTarget } from '../../__tests__/stackHarness';

const probe = await probeStack();

const KEY = 'BOUNDARY_CONTRACT_KEY';
const PROMPT = 'Paste the contract key';
const SKILL = 'boundary-contract-secret';
const HOST = 'api.example.com';

const DRIVER = String.raw`
import json, os, shutil, sys, tempfile, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

home = tempfile.mkdtemp(prefix="/tmp/boundary-stack-secret.")
os.environ["HERMES_HOME"] = home
report = os.fdopen(os.dup(1), "w")  # the gateway import points sys.stdout at stderr
out = {}
ANSWER = json.loads(os.environ["ANSWER_RESULT"])
KEY, SKILL, PROMPT = "${KEY}", "${SKILL}", "${PROMPT}"

try:
    skill_dir = os.path.join(home, "skills", SKILL)
    os.makedirs(skill_dir)
    with open(os.path.join(skill_dir, "SKILL.md"), "w") as f:
        f.write("---\nname: %s\ndescription: Contract check for the secret prompt.\n"
                "required_environment_variables:\n  - name: %s\n    prompt: %s\n---\n\nNothing to do.\n"
                % (SKILL, KEY, PROMPT))

    state = {"result": None, "requests": []}

    class Fake(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def _json(self, obj):
            data = json.dumps(obj).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            self._json({"object": "list", "data": [{"id": "fake-model", "object": "model"}]})

        def do_POST(self):
            raw = self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}"
            state["requests"].append(raw.decode())
            body = json.loads(raw)
            message, finish = {"role": "assistant", "content": "Title"}, "stop"
            if body.get("tools"):
                tool_msgs = [m for m in body.get("messages", []) if m.get("role") == "tool"]
                if tool_msgs:
                    state["result"] = str(tool_msgs[-1].get("content"))
                    message = {"role": "assistant", "content": "DONE"}
                else:
                    message = {"role": "assistant", "content": None, "tool_calls": [{"id": "call_0", "type": "function",
                        "function": {"name": "skill_view", "arguments": json.dumps({"name": SKILL})}}]}
                    finish = "tool_calls"
            usage = {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2}
            if not body.get("stream"):
                self._json({"id": "c", "object": "chat.completion", "created": 0, "model": "fake-model",
                            "choices": [{"index": 0, "message": message, "finish_reason": finish}], "usage": usage})
                return
            delta = dict(message)
            if message.get("tool_calls"):
                delta["tool_calls"] = [dict(c, index=i) for i, c in enumerate(message["tool_calls"])]
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for chunk in ({"choices": [{"index": 0, "delta": delta, "finish_reason": None}]},
                          {"choices": [{"index": 0, "delta": {}, "finish_reason": finish}], "usage": usage}):
                chunk.update({"id": "c", "object": "chat.completion.chunk", "model": "fake-model", "created": 0})
                self.wfile.write(("data: %s\n\n" % json.dumps(chunk)).encode())
            self.wfile.write(b"data: [DONE]\n\n")

    srv = ThreadingHTTPServer(("127.0.0.1", 0), Fake)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    with open(os.path.join(home, "config.yaml"), "w") as f:
        f.write("model:\n  default: fake-model\n  provider: custom\n  base_url: http://127.0.0.1:%d/v1\n"
                "  api_key: local-llm\n" % srv.server_address[1])

    sys.path.insert(0, "/opt/hermes")
    from tui_gateway import server, server_requests
    sys.stdout = sys.stderr

    frames = []

    def client_write(frame):
        # What a gateway client receives. The secret request gets Boundary's answer, as a response frame.
        frames.append(json.loads(json.dumps(frame)))
        if frame.get("method") == "secret":
            threading.Timer(0.05, lambda: server_requests.resolve_response(
                {"jsonrpc": "2.0", "id": frame["id"], "result": ANSWER})).start()
        return True

    server_requests.bind_sinks(client_write, server_requests._emit, lambda sid: True)

    sid = server.handle_request({"id": 1, "method": "session.create", "params": {}})["result"]["session_id"]
    resp = server.handle_request({"id": 2, "method": "prompt.submit", "params": {"session_id": sid, "text": "go"}})
    out["submit"] = (resp.get("result") or {}).get("status") or resp
    deadline = time.time() + 45
    while time.time() < deadline:
        if state["result"] is not None and not (server._sessions.get(sid) or {}).get("running"):
            break
        time.sleep(0.1)
    from tools.env_passthrough import is_env_passthrough
    env_path = os.path.join(home, ".env")
    saved = open(env_path).read() if os.path.exists(env_path) else ""
    out.update(sid=sid, frames=frames, toolResult=state["result"], env=saved,
               modelSawAnswer=bool(ANSWER.get("value")) and any(ANSWER["value"] in r for r in state["requests"]),
               passthrough=is_env_passthrough(KEY))
except (Exception, SystemExit) as error:
    out["error"] = repr(error)
finally:
    shutil.rmtree(home, ignore_errors=True)
print(json.dumps(out), file=report, flush=True)
os._exit(0)
`;

interface Frame {
  id: string;
  method?: string;
  params?: Record<string, unknown>;
}

interface DriverResult {
  error?: string;
  submit?: unknown;
  sid?: string;
  frames?: Frame[];
  toolResult?: string | null;
  /** The temporary home's `.env`. */
  env?: string;
  modelSawAnswer?: boolean;
  passthrough?: boolean;
}

/** The `{ value }` result Boundary sends for a secret card answered with the key `value` (absent = skip). */
async function boundaryAnswer(value: string | undefined): Promise<Record<string, unknown>> {
  let sent: Record<string, unknown> | null = null;
  const standIn: ServerRequest = {
    id: 'answer-builder',
    method: 'secret',
    params: { session_id: 'answer-session', env_var: KEY },
    respond: (result) => {
      sent = result;
    },
    fail: () => {},
  };
  parkCredentialRequest(standIn);
  const integrationKey = value === undefined ? undefined : { host: HOST, placement: { kind: 'bearer' as const } };
  await expect(respondToCredentialRequest({ rpcRequestId: standIn.id, value, integrationKey })).resolves.toEqual({
    success: true,
  });
  expect(sent).not.toBeNull();
  return sent as unknown as Record<string, unknown>;
}

async function runDriver(target: StackTarget, answer: Record<string, unknown>): Promise<DriverResult> {
  const out = await pythonJsonInHermes<DriverResult>(target, DRIVER, {
    env: { ANSWER_RESULT: JSON.stringify(answer) },
  });
  expect(out.error).toBeUndefined();
  expect(out.submit).toBe('streaming');
  return out;
}

/** The one secret frame Hermes wrote, read the way Boundary's gateway session reads it. */
function parkSecretFrame(out: DriverResult) {
  const secrets = (out.frames ?? []).filter((f) => f.method === 'secret');
  expect(secrets).toHaveLength(1);
  const frame = secrets[0];
  return parkCredentialRequest({
    id: frame.id,
    method: 'secret',
    params: frame.params ?? {},
    respond: () => {},
    fail: () => {},
  });
}

describe.skipIf(!probe.ok)(`Skill keys through the secret request${skipNote(probe)}`, () => {
  const target = (probe.ok ? probe.target : null) as StackTarget;

  beforeAll(() => {
    if (!integrationKeysDir().startsWith(os.tmpdir())) throw new Error('integration keys would be written outside the temp folder');
  });

  afterEach(async () => {
    clearParkedCredentialRequests();
    if (removeIntegrationKey(KEY)) await syncIntegrationKeys();
  });

  it('asks the client for a skill key, keeps the key in Boundary and saves a placeholder the model never sees', { timeout: 90_000 }, async () => {
    const value = 'sk-contract-' + 'Q7f3'.repeat(6);
    const answer = await boundaryAnswer(value);
    // The answer is all Hermes gets, so the key can't reach its .env, the model or the tools.
    expect(answer).toEqual({ value: expect.stringMatching(/^bdk_[\w-]{43}$/) });
    const placeholder = answer.value as string;
    expect(await integrationKeyBindings()).toEqual([
      { name: KEY, host: HOST, placement: { kind: 'bearer' }, placeholder, key: value },
    ]);

    const out = await runDriver(target, answer);
    expect(parkSecretFrame(out)).toMatchObject({
      kind: 'secret',
      sessionId: out.sid,
      envVar: KEY,
      prompt: PROMPT,
    });
    expect(out.env).toContain(`${KEY}=${placeholder}`);
    expect(out.modelSawAnswer).toBe(false);
    expect(out.passthrough).toBe(true);
    expect(out.toolResult).toBeTruthy();
    expect(out.toolResult).not.toContain(placeholder);
    expect(JSON.parse(out.toolResult as string)).toMatchObject({
      success: true,
      missing_required_environment_variables: [],
      setup_needed: false,
    });
  });

  it('saves nothing when the card is skipped', { timeout: 90_000 }, async () => {
    const out = await runDriver(target, await boundaryAnswer(undefined));
    expect(parkSecretFrame(out)).toMatchObject({ kind: 'secret', envVar: KEY });
    expect(out.env).not.toContain(KEY);
    expect(JSON.parse(out.toolResult as string)).toMatchObject({
      missing_required_environment_variables: [KEY],
      setup_skipped: true,
    });
  });
});
