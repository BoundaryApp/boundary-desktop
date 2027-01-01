/**
 * Stack contract: holding local turns and the model gate (workload scheduling plan, Phases 1a
 * and 1). Runs only under `bun run test:stack`.
 *
 * A fake model server on this machine (`countingModelServer.ts`) reports `parallel: 1` and counts
 * requests in flight. Real Hermes turns (AIAgent in the Hermes container, each in its own
 * session) are sent three at once, two ways:
 *
 * - Through Boundary's own scheduler and limit lookup, straight to the fake server. The server
 *   must never see two requests at once, every turn must finish, and each turn's model calls must
 *   come one at a time, which the hold relies on.
 * - With no scheduler, through a throwaway llm-proxy (`throwawayLlmProxy.ts`) and a real router
 *   whose model gate has a limit of 1. The first reply takes 45 s and Hermes's stale timeout is
 *   30 s, so a held turn finishes on its first attempt only if the router's empty chunks reach it
 *   through llm-proxy.
 *
 * Each turn runs in a temporary Hermes home under the container's /tmp, removed afterwards.
 * Nothing is written to the stack's data folder.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { InferenceChainEntryState } from '../../../../../shared/types/inferenceChain';
import { HERMES_ROUTER_SESSION_HEADER } from '../../../inference/inferenceRouterService';
import { startChainRouter, type ChainRouter, type RouterChain } from '../../../inference/router/chainRouter';
import { LLM_PROXY_PLACEHOLDER_KEY } from '../../llmProxyAdmin';
import { execInHermes, probeStack, pythonJsonInHermes, skipNote, type StackTarget } from '../../__tests__/stackHarness';
import { startThrowawayLlmProxy, type ThrowawayLlmProxy } from '../../__tests__/throwawayLlmProxy';
import { checkInTurn, joinTurnLine, resetWorkloadSchedulerForTests, type TurnNeed } from '../workloadScheduler';
import { resolveRepliesAtOnce } from '../workloadLimits';
import { startCountingModelServer, type CountingModelServer } from './countingModelServer';

const probe = await probeStack();

const TEMP_PREFIX = '/tmp/boundary-stack-workload.';
const MODEL = 'contract-model';
/** Long enough that overlapping turns would overlap at the server. */
const REPLY_DELAY_MS = 1_500;
/** Longer than the stale timeout the gated turns run with, so the turns behind it wait past it. */
const SLOW_REPLY_DELAY_MS = 45_000;
const STALE_TIMEOUT_S = 30;
const CHUNK_EVERY_MS = 10_000;

/** One real turn in session `SESSION_ID` against the fake server at `BASE_URL`. */
const TURN_PROGRAM = `
import json, os, sys
sys.path.insert(0, "/opt/hermes")
base = os.environ["BASE_URL"]
stale = os.environ.get("STALE_TIMEOUT_S")
if stale:
    os.environ["HERMES_STREAM_STALE_TIMEOUT"] = stale
turn_home = os.path.join(os.environ["HERMES_HOME"], os.environ["SESSION_ID"])
os.makedirs(turn_home)
os.environ["HERMES_HOME"] = turn_home
with open(os.path.join(turn_home, "config.yaml"), "w") as config:
    json.dump({"model": {"default": "${MODEL}", "base_url": base, "provider": "custom", "context_length": 128000},
        "providers": {"boundary-chain": {"base_url": base, "session_affinity_header": "${HERMES_ROUTER_SESSION_HEADER}"}}}, config)
try:
    from run_agent import AIAgent
    agent = AIAgent(model="${MODEL}", base_url=base, api_key=os.environ["API_KEY"], provider="custom", session_id=os.environ["SESSION_ID"],
        quiet_mode=True, enabled_toolsets=[], skip_context_files=True, skip_memory=True)
    result = agent.run_conversation("hi")
    print(json.dumps({"reply": (result or {}).get("final_response")}))
except (Exception, SystemExit) as error:
    print(json.dumps({"error": repr(error)}))
sys.stdout.flush()
os._exit(0)
`;

describe.skipIf(!probe.ok)(`Holding local turns for the model server${skipNote(probe)}`, () => {
  const target = (probe.ok ? probe.target : null) as StackTarget;
  let home = '';
  let fake: CountingModelServer;
  let slow: CountingModelServer;
  let router: ChainRouter | undefined;
  let proxy: ThrowawayLlmProxy | undefined;

  beforeAll(async () => {
    const options = { model: MODEL, sessionHeader: HERMES_ROUTER_SESSION_HEADER, chunkEveryMs: CHUNK_EVERY_MS };
    fake = await startCountingModelServer({ ...options, replyDelayMs: () => REPLY_DELAY_MS });
    slow = await startCountingModelServer({
      ...options,
      replyDelayMs: (n) => (n === 0 ? SLOW_REPLY_DELAY_MS : REPLY_DELAY_MS),
    });
    const made = await execInHermes(target, ['mktemp', '-d', `${TEMP_PREFIX}XXXXXX`]);
    home = made.stdout.trim();
    if (made.code !== 0 || !home.startsWith(TEMP_PREFIX)) {
      throw new Error(`couldn't make a temporary Hermes home in ${target.container}: ${made.stderr.trim()}`);
    }
  });

  afterAll(async () => {
    resetWorkloadSchedulerForTests();
    try {
      if (home.startsWith(TEMP_PREFIX)) await execInHermes(target, ['rm', '-rf', '--', home]);
    } finally {
      proxy?.remove();
      await router?.close();
      await fake?.close();
      await slow?.close();
    }
  });

  const runTurn = (sessionId: string, via: { baseUrl: string; apiKey: string; staleTimeoutS?: number }) =>
    pythonJsonInHermes<{ reply?: string; error?: string }>(target, TURN_PROGRAM, {
      env: {
        HERMES_HOME: home,
        SESSION_ID: sessionId,
        BASE_URL: via.baseUrl,
        API_KEY: via.apiKey,
        ...(via.staleTimeoutS ? { STALE_TIMEOUT_S: String(via.staleTimeoutS) } : {}),
      },
      timeoutMs: 150_000,
    });

  it('three sessions sent at once reach the server one at a time, and all finish', async () => {
    const limit = await resolveRepliesAtOnce({ endpointUrl: `http://127.0.0.1:${fake.port}/v1`, modelId: MODEL });
    expect(limit).toMatchObject({ limit: 1, reported: 1 });

    const heldIds: string[] = [];
    const send = async (sessionId: string) => {
      const place = joinTurnLine({
        requestId: `req-${sessionId}`,
        sessionIds: [sessionId],
        sentAt: Date.now(),
        signal: new AbortController().signal,
      });
      const need: TurnNeed = { kind: 'server', server: limit.server, limit: limit.limit };
      place.enter();
      try {
        if (!place.claim(need)) {
          await checkInTurn(place, async () => (place.claim(need) ? {} : 'wait'), () => heldIds.push(sessionId));
        }
        return await runTurn(sessionId, { baseUrl: `http://host.docker.internal:${fake.port}/v1`, apiKey: 'x' });
      } finally {
        place.leave();
      }
    };

    const results = await Promise.all(['hold-a', 'hold-b', 'hold-c'].map(send));

    expect(results).toEqual([{ reply: 'ok' }, { reply: 'ok' }, { reply: 'ok' }]);
    expect(new Set(heldIds)).toEqual(new Set(['hold-b', 'hold-c']));
    expect(fake.maxInFlight).toBe(1);
    // Each turn's calls came in one block: none of another session's calls came between them.
    const order = fake.sessions.filter((id, i) => id !== fake.sessions[i - 1]);
    expect(order).toEqual(['hold-a', 'hold-b', 'hold-c']);
  }, 180_000);

  it('three sessions with no scheduler reach the server one at a time through the router, and all finish', async () => {
    const routerToken = randomBytes(24).toString('hex');
    const sessions = ['gate-a', 'gate-b', 'gate-c'];
    const baseUrl = `http://127.0.0.1:${slow.port}/v1`;
    const entry: InferenceChainEntryState = { entry: { slot: 'local' }, key: 'local', stale: null, private: true };
    const chain: RouterChain = {
      entries: [entry],
      upstreams: { local: { baseUrl, modelId: MODEL, limit: { server: new URL(baseUrl).origin, requests: async () => 1 } } },
      modelId: MODEL,
      contextLength: 128000,
    };
    /** Every request that reached the router: one more than the turns means Hermes retried one. */
    const reached: string[] = [];
    const waited = new Set<string | null>();
    router = await startChainRouter({
      token: routerToken,
      getChain: (sessionKey) => {
        if (sessionKey) reached.push(sessionKey);
        return chain;
      },
      onGateWait: ({ sessionKey }) => waited.add(sessionKey),
    });
    proxy = await startThrowawayLlmProxy(target, { port: router.port, token: routerToken });
    const via = { baseUrl: `http://${proxy.name}:4000/v1`, apiKey: LLM_PROXY_PLACEHOLDER_KEY, staleTimeoutS: STALE_TIMEOUT_S };

    const results = await Promise.all(sessions.map((sessionId) => runTurn(sessionId, via)));

    expect(results).toEqual([{ reply: 'ok' }, { reply: 'ok' }, { reply: 'ok' }]);
    expect(slow.maxInFlight).toBe(1);
    expect(waited.size).toBe(2);
    expect([...reached].sort()).toEqual(sessions);
    expect([...slow.sessions].sort()).toEqual(sessions);
  }, 240_000);
});
