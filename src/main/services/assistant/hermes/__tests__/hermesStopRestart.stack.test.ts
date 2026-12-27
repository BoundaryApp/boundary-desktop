/**
 * Stack contract: a stopped reply keeps its Stopped ending after the app reconnects to Hermes.
 * Runs only under `bun run test:stack`.
 *
 * Runs against a throwaway gateway (standInGateway.ts): the pinned image with the stack's
 * overlays, on a stand-in model that streams text until it is cut off, so the turn can't turn into
 * a tool call or an approval. The chat is seeded with one turn (no model call), then sent a prompt.
 * Once text streams, the turn is stopped the way the chat screen's Stop does it
 * (settleInterruptedTurn, then session.interrupt). The app's gateway client is then closed and a
 * new one opened, as an app restart does. Hermes parks a session whose socket dropped and reaps it
 * after a grace period (HERMES_TUI_WS_ORPHAN_REAP_GRACE_S, 20 s in the pinned image); once it is
 * reaped, resuming by the stored id opens a new runtime id. The chat is read through
 * getHermesChatHistory by its stored id, as the chat screen reloads it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { HermesChatMessage } from '../../../../../shared/types/hermesChat';
import {
  getHermesGatewaySession,
  resetHermesGatewaySessionForTests,
  type HermesGatewaySession,
} from '../hermesGatewaySession';
import { getHermesChatHistory, resetHermesChatSessionsForTests } from '../hermesChatSessions';
import { resetReplyEndingsForTests, sessionSettled, settleInterruptedTurn } from '../hermesReplyEndings';
import { standInReady, standInSkipReason, startStandInGateway } from './standInGateway';

const PROMPT = 'Write until you are stopped.';
/** The stand-in model writes at once; Hermes builds the agent first. */
const FIRST_TEXT_TIMEOUT_MS = 60_000;
/** Starting the container, which has its own limit of 120 s. */
const START_TIMEOUT_MS = 150_000;
/** The pinned image's orphan grace is 20 s; the reaper then waits for the turn to settle. */
const REAP_TIMEOUT_MS = 90_000;
const REAP_POLL_MS = 1_000;

const SEED: HermesChatMessage[] = [
  { role: 'user', content: 'Seed question for the stop-restart check.' } as HermesChatMessage,
  { role: 'assistant', content: 'Seed answer for the stop-restart check.' } as HermesChatMessage,
];

/** Resolves on the session's first streamed text; rejects if its turn ends first or never streams. */
function firstTextOrEnd(gateway: HermesGatewaySession, sessionId: string): { done: Promise<void>; off: () => void } {
  const offs: Array<() => void> = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  const off = () => {
    if (timer) clearTimeout(timer);
    for (const f of offs) f();
  };
  const done = new Promise<void>((resolve, reject) => {
    offs.push(
      gateway.on('message.delta', (event) => {
        const text = (event.payload as { text?: unknown } | undefined)?.text;
        if (event.session_id !== sessionId || typeof text !== 'string' || !text.trim()) return;
        off();
        resolve();
      })
    );
    offs.push(
      gateway.on('message.complete', (event) => {
        if (event.session_id !== sessionId) return;
        off();
        const status = (event.payload as { status?: unknown } | undefined)?.status;
        reject(new Error(`turn ended before any text streamed (status ${String(status)})`));
      })
    );
    timer = setTimeout(() => {
      off();
      reject(new Error(`no text streamed within ${FIRST_TEXT_TIMEOUT_MS} ms`));
    }, FIRST_TEXT_TIMEOUT_MS);
  });
  return { done, off };
}

/**
 * Whether Hermes still holds the runtime id live (attached, or parked after a socket drop).
 * session.live_status reads memory only and never reattaches. Asked by session_id alone, it
 * answers a live record with its stored key, and an unknown id with `session_key: null`
 * (agent/gateway_liveness.py, live_status_handler).
 */
async function isLive(gateway: HermesGatewaySession, sessionId: string): Promise<boolean> {
  const client = await gateway.ensureConnected();
  const raw = (await client.request('session.live_status', { session_id: sessionId })) as { session_key?: unknown };
  return typeof raw.session_key === 'string' && raw.session_key.length > 0;
}

const lastAssistant = (messages: HermesChatMessage[]) => [...messages].reverse().find((m) => m.role === 'assistant');

describe.skipIf(!standInReady)(`Stopped reply through a gateway reconnect${standInReady ? '' : ` (skipped: ${standInSkipReason})`}`, () => {
  let standIn: Awaited<ReturnType<typeof startStandInGateway>> | undefined;
  let firstRuntimeId = '';
  let storedId = '';
  let sawLiveBeforeReap = false;

  beforeAll(async () => {
    standIn = await startStandInGateway();
    resetHermesGatewaySessionForTests();
    resetHermesChatSessionsForTests();
    resetReplyEndingsForTests();
    const gateway = getHermesGatewaySession();
    await gateway.ensureConnected();
    firstRuntimeId = await gateway.createSessionWithSeed({
      title: 'Boundary stack test: stop through restart',
      messages: SEED,
    });
    storedId = gateway.storedSessionId(firstRuntimeId);
    if (!firstRuntimeId) throw new Error('session.create returned no runtime id');

    // Stop once text streams, the way runJsonRpcTurn's abort handler does.
    const firstText = firstTextOrEnd(gateway, firstRuntimeId);
    try {
      const submitted = await gateway.submitPrompt(firstRuntimeId, PROMPT);
      expect(submitted.status).toBe('streaming');
      await firstText.done;
    } finally {
      firstText.off();
    }
    settleInterruptedTurn(firstRuntimeId, 'stopped', true);
    await gateway.cancelPrompt(firstRuntimeId);
    await sessionSettled(firstRuntimeId);

    // The app quits: its socket closes and its in-memory state goes.
    resetHermesGatewaySessionForTests();
    resetHermesChatSessionsForTests();
    resetReplyEndingsForTests();

    // The app starts again. Wait for Hermes to reap the parked session without reattaching it
    // (session.active_list only reads; a resume would reattach).
    const deadline = Date.now() + REAP_TIMEOUT_MS;
    const fresh = getHermesGatewaySession();
    while (await isLive(fresh, firstRuntimeId)) {
      sawLiveBeforeReap = true;
      if (Date.now() > deadline) throw new Error(`Hermes did not reap ${firstRuntimeId} within ${REAP_TIMEOUT_MS} ms`);
      await new Promise((r) => setTimeout(r, REAP_POLL_MS));
    }
  }, START_TIMEOUT_MS + FIRST_TEXT_TIMEOUT_MS + REAP_TIMEOUT_MS + 30_000);

  // The chat goes with the container.
  afterAll(async () => {
    resetHermesGatewaySessionForTests();
    await standIn?.close();
  });

  it('parks the session after the socket drops, then reaps it', () => {
    expect(storedId).toBeTruthy();
    expect(sawLiveBeforeReap).toBe(true);
  });

  it('reloads the chat by its stored id under a new runtime id, with the reply still Stopped', async () => {
    const history = await getHermesChatHistory(storedId);
    expect(history.success).toBe(true);
    expect(history.sessionId).toBeTruthy();
    expect(history.sessionId).not.toBe(firstRuntimeId);
    expect(history.messages.some((m) => m.content === SEED[0].content)).toBe(true);
    const reply = lastAssistant(history.messages);
    expect(reply?.content).not.toBe(SEED[1].content);
    expect(reply?.ending).toBe('stopped');
  });
});
