/**
 * The stack's edge as a plan run sees it: the chats Hermes holds, and the turns it runs in them.
 * `request` answers as Hermes v1.0.0 does (`tui_gateway/methods_session.py`,
 * `session_registry.py`, `session_auto_continue.py`), and the real gateway client reads it.
 */
import { vi } from 'vitest';
import { FINISH_STEP_HERMES_NAME, type StepOutcome } from '../../../../../shared/stepPlans';
import type { StepTurnEnd } from '../hermesChatSessions';
import { HermesGatewaySession } from '../hermesGatewaySession';
import type { TranscriptRow } from '../hermesTranscriptMap';
import type { PlanRunChats } from '../planRunSteps';
import type { JsonRpcGatewayClient } from '../vendor';
import { JsonRpcGatewayError } from '../vendor/json-rpc-channel';

interface FakeSession {
  rows: TranscriptRow[];
  running: boolean;
  /** Held in memory, so a resume is warm. */
  live: boolean;
  /** A turn marker a hard kill left: the next cold resume continues the turn. */
  marker: boolean;
  /** An interrupt came since the last prompt: a continuation that hasn't started won't. */
  cancelled: boolean;
  approval: boolean;
}

interface Turn {
  sessionId: string;
  text: string;
  end(end: StepTurnEnd): void;
}

export function fakePlanChats() {
  const sessions = new Map<string, FakeSession>();
  const approvalListeners = new Set<() => void>();
  let turn: Turn | null = null;
  const w = {
    /** Every prompt Hermes accepted, in order. */
    prompts: [] as string[],
    created: [] as string[],
    interrupted: [] as string[],
    replayed: [] as string[],
    gateway: newGateway(),
    /** Kept back until released, as a turn that waits for its local model server is. */
    heldBack: false,
    /** False while the socket is down: requests fail, and a Stop doesn't reach Hermes. */
    connected: true,
    createChat: vi.fn(async (): Promise<string> => w.gateway.storedSessionId(await w.gateway.createSessionWithSeed())),
    summarise: vi.fn(async (_sessionId: string, _signal: AbortSignal): Promise<{ text: string } | { error: string }> => ({ text: 'Tidy.' })),
    agentHeld: vi.fn((_slug: string) => false),
    session: (id: string): FakeSession => {
      if (!sessions.has(id)) sessions.set(id, { rows: [], running: false, live: true, marker: false, cancelled: false, approval: false });
      return sessions.get(id)!;
    },
    turn: (): Turn => {
      if (!turn) throw new Error('No turn is running');
      return turn;
    },
    idle: () => turn === null,
    /** Ends the running turn, with its reply in the transcript. */
    finish(text = 'All done.'): void {
      const { sessionId, end } = w.turn();
      const session = w.session(sessionId);
      session.rows.push({ role: 'assistant', text });
      session.running = false;
      end({ end: 'finished', text });
    },
    /** The transcript row of a `finish_step` call. */
    reportRow(sessionId: string, runId: string, stepId: string, outcome: StepOutcome = 'done'): void {
      w.session(sessionId).rows.push({
        role: 'tool',
        name: FINISH_STEP_HERMES_NAME,
        args: { run_id: runId, step_id: stepId, summary: `Row says ${stepId}`, outcome },
      });
    },
    /** `stop` ends sessions; `kill` also leaves each running turn its marker. The client then can't tell how its turn ended. */
    stackDown(how: 'stop' | 'kill'): void {
      for (const session of sessions.values()) {
        if (session.running && how === 'kill') session.marker = true;
        session.running = false;
        session.live = false;
      }
      w.loseTurn();
    },
    /** The connection drops, and the client gives up on the turn. Hermes may go on with it. */
    loseTurn(): void {
      w.connected = false;
      turn?.end({ end: 'unknown' });
    },
    /** Hermes starts the continuation it scheduled, unless it was interrupted first. */
    continueTurn(sessionId: string, prompt: string): void {
      const session = w.session(sessionId);
      if (session.cancelled) return;
      session.rows.push({ role: 'user', display_kind: 'auto_continue', text: `[System note]\n\n${prompt}` });
      session.running = true;
    },
    /** Boundary restarts: what it held of the turn is gone, and Hermes's sessions stay as they are. */
    relaunch(): void {
      turn = null;
      w.connected = true;
      w.gateway = newGateway();
    },
    approval(sessionId: string, waiting: boolean): void {
      w.session(sessionId).approval = waiting;
      for (const listener of approvalListeners) listener();
    },
  };

  function request(method: string, params: Record<string, unknown>): unknown {
    if (!w.connected) throw new Error('gateway not connected');
    if (method === 'session.create') {
      const created = `run-chat-${w.created.length + 1}`;
      w.created.push(created);
      return { session_id: `rt-${created}`, stored_session_id: created };
    }
    const id = String(params.session_id);
    if (method === 'session.interrupt') {
      // Hermes finds live sessions only, by runtime id.
      const live = sessions.get(id.replace(/^rt-/, ''));
      if (!id.startsWith('rt-') || !live?.live) throw new JsonRpcGatewayError('session not found', { code: 4001 });
      live.running = false;
      live.marker = false;
      live.cancelled = true;
      w.interrupted.push(id.replace(/^rt-/, ''));
      return { status: 'interrupted' };
    }
    if (method !== 'session.resume') throw new Error(`Not faked: ${method}`);
    const session = sessions.get(id);
    // The row is written on the first prompt.
    if (!session || session.rows.length === 0) throw new JsonRpcGatewayError('session not found', { code: 4007 });
    const reply = { session_id: `rt-${id}`, stored_session_id: id, messages: [...session.rows] };
    if (session.live) {
      return { ...reply, running: session.running, status: session.running ? 'working' : 'idle', turn_started_at: session.running ? 1 : null };
    }
    session.live = true;
    const continues = session.marker;
    session.marker = false;
    return { ...reply, running: false, status: 'idle', ...(continues ? { auto_continue: { attempt: 1, interrupted_at: 1 } } : {}) };
  }

  function newGateway(): HermesGatewaySession {
    const gateway = new HermesGatewaySession();
    vi.spyOn(gateway, 'ensureConnected').mockResolvedValue({
      request: async (method: string, params: Record<string, unknown>) => request(method, params),
    } as unknown as JsonRpcGatewayClient);
    return gateway;
  }

  const chats: PlanRunChats = {
    agentOf: () => 'hob',
    agentHeld: (slug) => w.agentHeld(slug),
    summarise: (sessionId, signal) => w.summarise(sessionId, signal),
    create: () => w.createChat(),
    // As runPlanStepTurn: a turn withdrawn or stopped ends as `stopped`, and a rejected `onSubmitted` rejects.
    runTurn: async ({ sessionId, text, signal, onSubmitted, onHeld }) => {
      if (w.heldBack) {
        onHeld(true);
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
        onHeld(false);
        return { end: 'stopped' };
      }
      const session = w.session(sessionId);
      session.rows.push({ role: 'user', text });
      session.running = true;
      session.live = true;
      session.cancelled = false;
      w.prompts.push(text);
      const ended = new Promise<StepTurnEnd>((resolve) => {
        const mine: Turn = {
          sessionId,
          text,
          end: (end) => {
            if (turn === mine) turn = null;
            resolve(end);
          },
        };
        turn = mine;
        signal.addEventListener('abort', () => {
          if (w.connected) session.running = false;
          mine.end({ end: 'stopped' });
        });
      });
      await onSubmitted();
      return ended;
    },
    transcript: (sessionId) => w.gateway.readTranscript(sessionId),
    interrupt: (runtimeId) => w.gateway.interruptTurn(runtimeId),
    replayApprovals: async (runtimeId) => {
      w.replayed.push(runtimeId);
    },
    approvalWaiting: (sessionId) => sessions.get(sessionId)?.approval ?? false,
    onApprovalsChanged: (listener) => {
      approvalListeners.add(listener);
      return () => approvalListeners.delete(listener);
    },
  };
  return Object.assign(w, { chats });
}
