/**
 * Stopping a step's turn in Hermes when aborting it here may not reach it: a launch before this one
 * sent it, or the connection was down. After a crash, opening the chat can also continue the turn.
 * The stored run keeps `interrupt` until Hermes has been told, so a quit in between loses nothing.
 */
import type { PlanRunState } from '../../../../shared/stepPlans';
import { errorIdentity } from '../../../../shared/utils/errorText';
import type { PlanRunChats } from './planRunSteps';
import { plansWithRuns, updateRun } from './stepPlanStore';

const RETRY_MS = 5_000;
/** Then it waits for the next change of the stack, or the next launch. */
const MAX_TRIES = 12;

/** `ended`, marked when `run` had a step in Hermes. A held run has none: its step's turn is over. */
export function withInterrupt(run: PlanRunState, ended: PlanRunState): PlanRunState {
  const inHermes = run.status === 'running' && run.sessionId && Object.values(run.steps).some((step) => step.state === 'running');
  return inHermes ? { ...ended, interrupt: true } : ended;
}

export interface PlanRunInterrupts {
  /** Interrupts every step that still needs it, now or once the run's stack is ready. */
  settle(): void;
  /** Stops trying; what is left is stored. */
  suspend(): void;
}

export function createPlanRunInterrupts(options: {
  chats: Pick<PlanRunChats, 'transcript' | 'interrupt'>;
  /** The run's stack is the one Boundary is on; null when nothing says which stack it had. */
  isHome(runId: string): Promise<boolean | null>;
  stackReady(): boolean;
  suspended(): boolean;
  track(work: Promise<unknown>, what: string): void;
  log(message: string, data?: Record<string, unknown>): void;
}): PlanRunInterrupts {
  const { chats, suspended, track, log } = options;
  /** The runs' chats, by run id. Kept here too, since deleting the plan's chat deletes the stored run. */
  const pending = new Map<string, string>();
  const busy = new Set<string>();
  let tries = 0;
  let retry: ReturnType<typeof setTimeout> | null = null;

  function done(runId: string): void {
    pending.delete(runId);
    updateRun(runId, ({ interrupt: _interrupt, ...run }) => run);
  }

  async function interrupt(runId: string, sessionId: string): Promise<void> {
    if (busy.has(runId)) return;
    busy.add(runId);
    try {
      const home = await options.isHome(runId);
      if (home === null) return done(runId);
      if (!home || !options.stackReady() || suspended()) return;
      // Hermes interrupts live sessions only, so the chat is opened first.
      const transcript = await chats.transcript(sessionId);
      if (suspended()) return;
      const last = transcript?.rows.findLast((row) => row.role === 'user');
      // With no user row yet, the turn is the run's first step, still starting.
      const users = transcript?.running && last && !(last.text ?? last.content ?? '').includes(`run ${runId}, step `);
      // An idle chat is interrupted too: that is what keeps Hermes from continuing the turn.
      if (transcript && !users) await chats.interrupt(transcript.runtimeId);
      done(runId);
      log('stopped step interrupted', { runId, found: Boolean(transcript) });
    } catch (error) {
      log('stopped step not interrupted', { runId, ...errorIdentity(error) });
      if (suspended() || retry || tries >= MAX_TRIES) return;
      tries += 1;
      retry = setTimeout(() => {
        retry = null;
        attempt();
      }, RETRY_MS);
    } finally {
      busy.delete(runId);
    }
  }

  function attempt(): void {
    if (suspended()) return;
    for (const { plan } of plansWithRuns()) {
      if (plan.run.interrupt && plan.run.sessionId) pending.set(plan.run.id, plan.run.sessionId);
    }
    for (const [runId, sessionId] of pending) track(interrupt(runId, sessionId), 'interrupt');
  }

  return {
    settle: () => {
      tries = 0;
      attempt();
    },
    suspend: () => {
      if (retry) clearTimeout(retry);
      retry = null;
    },
  };
}
