/**
 * Creating the bundled Podman machine as a durable run (ADR 0085): kind `engine.create`, one
 * journal step, `init`. Every other step of the runtime resolve reads the machine's state and
 * converges when run again, so only creation is journaled. An `init` cut off by a quit or crash
 * can leave a machine that `machine list` shows but that won't start; its reconcile removes such a
 * machine so the body creates it again.
 *
 * Kind, step key and input are journal format: changing them needs a new definition `version`.
 */
import type { ReconcileAnswer, RunDefinition } from 'durable-runs';
import { errorText } from '../../../shared/utils/errorText';

export const ENGINE_CREATE = 'engine.create';
export const ENGINE_CREATE_DEDUPE = 'engine-create';
/** Its engine's fixed scope: the bundled engine is this Mac's, whatever stack location is active. */
export const ENGINE_CREATE_SCOPE = 'engine';

export interface EngineCreateInput {
  machineName: string;
  memoryMiB: number;
  diskGiB: number;
  bundledImage: boolean;
}

/** `started` is false when the machine exists but `init --now` didn't start it. */
export type EngineCreateResult = { started: boolean };

export interface EngineCreateDeps {
  /** Whether `machine list` shows the machine. Throws when the list can't be read. */
  listed(): Promise<boolean>;
  /** `machine rm -f`. Throws when it fails. */
  remove(): Promise<void>;
  /** `machine init` with its fallbacks; `restarted` when the reconcile removed a half-made machine. */
  create(options: { restarted: boolean; signal: AbortSignal }): Promise<EngineCreateResult>;
  /** True from quit on: no step outcome may be journaled after it. */
  suspended(): boolean;
  log(message: string, data: Record<string, unknown>): void;
}

const never = new Promise<never>(() => undefined);

export function engineCreateDefinition(deps: EngineCreateDeps): RunDefinition<EngineCreateInput, unknown> {
  // One creation runs at a time (the dedupe key), so one flag carries the reconcile's answer to the body.
  let restarted = false;
  return {
    kind: ENGINE_CREATE,
    version: 1,
    run: async (ctx): Promise<EngineCreateResult> => {
      return ctx.step<EngineCreateResult>(
        'init',
        {
          onResume: {
            reconcile: async (): Promise<ReconcileAnswer<EngineCreateResult>> => {
              try {
                if (!(await deps.listed())) return { happened: false };
                // Nothing has run in it: the stack waits on this same resolve. Make it again.
                await deps.remove();
                if (deps.suspended()) return never;
                restarted = true;
                return { happened: false };
              } catch (error) {
                if (deps.suspended()) return never;
                deps.log('engine create unanswered', { error: errorText(error) });
                return { happened: 'unknown' };
              }
            },
          },
        },
        async (scope): Promise<EngineCreateResult> => {
          if (deps.suspended()) return never;
          const controller = new AbortController();
          const abort = () => controller.abort();
          if (scope.signal.aborted) abort();
          scope.signal.addEventListener('abort', abort, { once: true });
          const wasRestarted = restarted;
          restarted = false;
          try {
            const result = await deps.create({ restarted: wasRestarted, signal: controller.signal });
            if (deps.suspended()) return never;
            return { started: result.started };
          } catch (error) {
            if (deps.suspended()) return never;
            throw error;
          } finally {
            scope.signal.removeEventListener('abort', abort);
          }
        }
      );
    },
  };
}
