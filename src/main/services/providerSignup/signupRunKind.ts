/**
 * The provider sign-up as a durable run (ADR 0085): kind `provider.signup`. The run is an event
 * loop. `event-<n>` waits in `ctx.need` for the next event the host holds for this run (`sent`,
 * `report` or `connect`); a `connect` runs `take-and-save-<n>` and `probe-<n>`. The chat exists
 * before the run starts, so its id is part of the input.
 *
 * Kind, step keys and inputs are journal format: changing them needs a new definition `version`.
 * No journaled value holds the key, a password, a code or the recipe text.
 */
import type { ReconcileAnswer, RunDefinition } from 'durable-runs';
import { catalogEntry, type CatalogEntry, type CatalogProviderId } from '../../../shared/providerCatalog';
import type { SignupReport } from '../../../shared/providerSignupRuns';
import type { SignupConnectOutcome } from '../../../shared/types/hermesChat';
import type { LlmSlotHealth } from '../../../shared/types/onboarding';
import type { SignupProfile } from '../../../shared/types/providerSignup';
import { isRecord } from '../../../shared/utils/isRecord';
import type { TakeAndSaveResult } from './connectCapture';

export const SIGNUP_RUN = 'provider.signup';
export const SIGNUP_RUN_DEDUPE = 'provider-signup';

export interface SignupRunInput {
  catalogId: CatalogProviderId;
  reportId: string;
  sessionId: string;
  profile: SignupProfile;
}

export type SignupEvent =
  | { type: 'sent' }
  | { type: 'report'; report: SignupReport }
  | { type: 'connect'; captureId: string; slotHadKey: boolean };

export interface SignupRunOutput {
  connectedAt: string;
  health: LlmSlotHealth;
  isDefault: boolean;
}

export interface SignupRunDeps {
  /** Takes the event `need` returned off the host's queue for this run. */
  consume(reportId: string): void;
  takeAndSave(entry: CatalogEntry, captureId: string, onTakeSent: () => Promise<void>, signal: AbortSignal): Promise<TakeAndSaveResult>;
  slotHasKey(entry: CatalogEntry): boolean;
  probe(entry: CatalogEntry, isDefault: boolean): Promise<{ health: LlmSlotHealth; isDefault: boolean }>;
  /** After a connect's outcome is journaled (failure) or probed (success); the host resolves a waiting Connect. */
  onConnectOutcome(runId: string, outcome: SignupConnectOutcome): void;
  /**
   * True once quit began: quit drops the gateway and may stop the stack, so what a step sees after
   * that is teardown, not an answer. Such a step never returns and runs again on the next launch.
   */
  suspended(): boolean;
  now(): number;
}

type ProbeStepResult = { health: LlmSlotHealth; isDefault: boolean; connectedAt: string };

const REPEAT = { onResume: 'repeat' } as const;

/** What a step body returns once quit began: nothing is journaled, and the step runs again on the next launch. */
const never = new Promise<never>(() => undefined);

export const signupResource = (reportId: string): string => `signup:${reportId}`;

export function signupDefinition(deps: SignupRunDeps): RunDefinition<SignupRunInput, SignupRunOutput> {
  return {
    kind: SIGNUP_RUN,
    version: 1,
    run: async (ctx, input): Promise<SignupRunOutput> => {
      const entry = catalogEntry(input.catalogId);
      if (!entry) throw new Error('Unknown model source.');
      const { displayName } = entry;

      for (let n = 1; ; n += 1) {
        // Waits inside the step, so a replay returns the journaled event without waiting.
        const event = await ctx.step<SignupEvent>(`event-${n}`, REPEAT, async () => {
          const next = await ctx.need<SignupEvent>(signupResource(input.reportId));
          // Left on the queue: a Connect told during quit that its key wasn't taken must not be taken now.
          if (deps.suspended()) return never;
          deps.consume(input.reportId);
          return next;
        });
        if (event.type !== 'connect') continue;

        const stored = await ctx.step<TakeAndSaveResult>(
          `take-and-save-${n}`,
          {
            onResume: {
              reconcile: async (checkpoints): Promise<ReconcileAnswer<TakeAndSaveResult>> => {
                const sent = checkpoints.some((c) => isRecord(c) && c.takeSent === true);
                if (sent && !event.slotHadKey && deps.slotHasKey(entry)) {
                  return { happened: true, result: { ok: true, isDefault: false } };
                }
                return { happened: false };
              },
            },
          },
          async (scope) => {
            const r = await deps.takeAndSave(entry, event.captureId, () => scope.checkpoint({ takeSent: true }), scope.signal);
            // A failure during quit is the gateway going away; the reconcile decides on the next launch.
            if (deps.suspended()) return never;
            // Projected, so nothing else a result carries reaches the journal.
            return 'error' in r ? { ok: false, error: r.error } : { ok: true, isDefault: r.isDefault };
          }
        );
        if ('error' in stored) {
          deps.onConnectOutcome(ctx.runId, { ok: false, catalogId: input.catalogId, displayName, error: stored.error });
          continue;
        }

        const probed = await ctx.step<ProbeStepResult>(`probe-${n}`, REPEAT, async () => {
          const result = await deps.probe(entry, stored.isDefault);
          if (deps.suspended()) return never;
          return { ...result, connectedAt: new Date(deps.now()).toISOString() };
        });
        deps.onConnectOutcome(ctx.runId, {
          ok: true,
          catalogId: input.catalogId,
          displayName,
          health: probed.health,
          isDefault: probed.isDefault,
        });
        return { connectedAt: probed.connectedAt, health: probed.health, isDefault: probed.isDefault };
      }
    },
  };
}
