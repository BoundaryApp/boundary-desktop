/**
 * Stack contract: a board task's worker answered by the test packages' stand-in, through
 * Boundary's router. Runs only under `bun run test:stack`.
 *
 * A throwaway Hermes container (`throwawayHermes.ts`) with an empty board files two tasks and
 * dispatches them, as the gateway's dispatcher does each minute. Its worker reaches a real router
 * through a throwaway llm-proxy, and the router serves its default chain, as it does for any session
 * Boundary hasn't registered. The stand-in then holds, takes a note, blocks and finishes on cue.
 *
 * The stack only has to be installed: its images are used, and none of its containers, its board or its
 * data folder.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { InferenceChainEntryState } from '../../../../../shared/types/inferenceChain';
import { echoRecords, resetEchoForTests } from '../../../inference/confidential/devEcho';
import { cueEchoTask, ECHO_TASK } from '../../../inference/confidential/devEchoTasks';
import { HERMES_ROUTER_SESSION_HEADER } from '../../../inference/inferenceRouterService';
import { startChainRouter, type ChainRouter, type RouterChain } from '../../../inference/router/chainRouter';
import { LLM_PROXY_PLACEHOLDER_KEY } from '../../llmProxyAdmin';
import { findStackImages, makeThrowawayNetwork, startThrowawayHermes, type StackImages, type ThrowawayHermes } from '../../__tests__/throwawayHermes';
import { startThrowawayLlmProxy, type ThrowawayLlmProxy } from '../../__tests__/throwawayLlmProxy';
import { startEchoModelServer } from './echoModelServer';

const found = findStackImages();
const missing = 'reason' in found ? found.reason : null;
if (missing) console.warn(`[test:stack] skipping: ${missing}`);

const MODEL = 'contract-model';
const HELD = 'held';
const ASKING = 'asking';
/** A worker starts a gateway for its home first. */
const START_WAIT = { timeout: 150_000, interval: 1_000 };
const STEP_WAIT = { timeout: 90_000, interval: 1_000 };

interface Shown {
  task: { status: string };
  events: { kind: string; payload: Record<string, unknown> | null }[];
  runs: unknown[];
}

describe.skipIf(missing !== null)(`A board task's worker and the stand-in${missing ? ` (skipped: ${missing})` : ''}`, () => {
  const images = found as StackImages;
  let network: ReturnType<typeof makeThrowawayNetwork> | undefined;
  const sessionKeys = new Set<string | null>();
  let model: Awaited<ReturnType<typeof startEchoModelServer>> | undefined;
  let router: ChainRouter | undefined;
  let proxy: ThrowawayLlmProxy | undefined;
  let hermes: ThrowawayHermes | undefined;
  let held = '';
  let asking = '';

  const kanban = (...args: string[]): Promise<string> => {
    if (!hermes) throw new Error('no throwaway Hermes');
    return hermes.hermes(['kanban', ...args]);
  };
  const show = async (id: string): Promise<Shown> => JSON.parse(await kanban('show', id, '--json')) as Shown;
  const requests = (prompt: string) => echoRecords().filter((record) => record.prompt === prompt);
  const file = async (prompt: string, directive: string): Promise<string> => {
    const body = `This is a test. [[rc:${prompt}]] [[rc:${directive}]]`;
    const made = await kanban('create', `Boundary test ${prompt}`, '--body', body, '--assignee', 'default', '--workspace', 'scratch', '--max-runtime', '15m', '--json');
    return (JSON.parse(made) as { id: string }).id;
  };

  beforeAll(async () => {
    resetEchoForTests();
    model = await startEchoModelServer(MODEL);
    const entry: InferenceChainEntryState = { entry: { slot: 'local' }, key: 'local', stale: null, private: true };
    const chain: RouterChain = {
      entries: [entry],
      upstreams: { local: { baseUrl: `http://127.0.0.1:${model.port}/v1`, modelId: MODEL } },
      modelId: MODEL,
      contextLength: 128000,
    };
    const token = randomBytes(24).toString('hex');
    router = await startChainRouter({
      token,
      getChain: (sessionKey) => {
        sessionKeys.add(sessionKey);
        return chain;
      },
    });
    network = makeThrowawayNetwork(images.target.docker);
    proxy = await startThrowawayLlmProxy(images.target, { port: router.port, token }, { image: images.llmProxy, network: network.name });
    const base = `http://${proxy.name}:4000/v1`;
    hermes = await startThrowawayHermes(images.target, { image: images.hermes, network: network.name }, {
      model: { default: MODEL, base_url: base, provider: 'custom', api_key: LLM_PROXY_PLACEHOLDER_KEY, context_length: 128000 },
      providers: { 'boundary-chain': { base_url: base, api_key: LLM_PROXY_PLACEHOLDER_KEY, session_affinity_header: HERMES_ROUTER_SESSION_HEADER } },
      // The test dispatches by hand, so no tick comes between its steps.
      kanban: { dispatch_in_gateway: false },
    });
  }, 180_000);

  afterAll(async () => {
    hermes?.remove();
    proxy?.remove();
    network?.remove();
    await router?.close();
    await model?.close();
  });

  it('both workers reach the first model in the default chain', async () => {
    held = await file(HELD, ECHO_TASK.hold);
    asking = await file(ASKING, ECHO_TASK.ask);
    await kanban('dispatch', '--json');
    await vi.waitFor(() => {
      expect(requests(HELD).length).toBeGreaterThan(0);
      expect(requests(ASKING).length).toBeGreaterThan(0);
    }, START_WAIT);
    // Each worker's own session, which no chat registered a chain for.
    expect([...sessionKeys].filter(Boolean).length).toBeGreaterThanOrEqual(2);
  }, 200_000);

  it('a note reaches a working task by its next step', async () => {
    // The worker's first look at the comments only marks where they start.
    await vi.waitFor(() => expect(requests(HELD).length).toBeGreaterThanOrEqual(3), STEP_WAIT);
    await kanban('comment', held, `Test note [[rc:${ECHO_TASK.note}]]`, '--author', 'user');
    const sentAt = Date.now();
    await vi.waitFor(async () => {
      const { events } = await show(held);
      expect(events.filter(({ kind, payload }) => kind === 'heartbeat' && payload?.note === ECHO_TASK.ack)).toHaveLength(1);
    }, STEP_WAIT);
    const since = requests(HELD).filter(({ at }) => at > sentAt);
    const first = since.findIndex(({ messages }) => messages.some(({ tags }) => tags.includes(ECHO_TASK.note)));
    expect(first).toBeGreaterThanOrEqual(0);
    expect(first).toBeLessThanOrEqual(1);
    expect((await show(held)).task.status).toBe('running');
  }, 200_000);

  it('a cued task blocks on its question', async () => {
    expect((await show(asking)).task.status).toBe('running');
    cueEchoTask(ASKING);
    await vi.waitFor(async () => expect((await show(asking)).task.status).toBe('blocked'), STEP_WAIT);
    const blocked = (await show(asking)).events.filter(({ kind }) => kind === 'blocked');
    expect(blocked).toHaveLength(1);
    expect(blocked[0].payload).toMatchObject({ kind: 'needs_input', reason: ECHO_TASK.question });
  }, 120_000);

  it('a reply and unblock start a second run that finishes', async () => {
    await kanban('comment', asking, `Test reply [[rc:${ECHO_TASK.reply}]]`, '--author', 'user');
    await kanban('unblock', asking);
    expect((await show(asking)).task.status).toBe('ready');
    // The first run's process may take a moment to leave after its block.
    await vi.waitFor(async () => {
      await kanban('dispatch', '--json');
      expect((await show(asking)).task.status).toBe('done');
    }, { timeout: 150_000, interval: 3_000 });
    expect((await show(asking)).runs).toHaveLength(2);
  }, 200_000);
});
