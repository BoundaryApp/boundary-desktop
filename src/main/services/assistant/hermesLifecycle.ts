import { persistDebugLog } from '../../persistDebugLog';
import { errorName } from '../../../shared/utils/errorText';

/** Why the `hermes` container was started, restarted or recreated. */
export type HermesReplacedReason = 'start' | 'settings-restart' | 'web-search' | 'project-mounts' | 'addon-reload';

type HermesReplacedListener = (reason: HermesReplacedReason) => void | Promise<void>;
type BeforeStackUpListener = () => Promise<void>;

const replacedListeners = new Set<HermesReplacedListener>();
const beforeUpListeners = new Set<BeforeStackUpListener>();
let replacements = 0;

/**
 * How many times hermes was started, restarted or recreated in this run. Each one ends every live
 * session, so a caller that waited compares counts to know whether it has to resume its own.
 */
export function hermesReplacements(): number {
  return replacements;
}

/** Runs `listener` after a successful hermes start, restart or recreate. Returns an unsubscribe function. */
export function onHermesReplaced(listener: HermesReplacedListener): () => void {
  const entry: HermesReplacedListener = (reason) => listener(reason);
  replacedListeners.add(entry);
  return () => void replacedListeners.delete(entry);
}

/**
 * Tells the listeners hermes was started, restarted or recreated. Returns without waiting for
 * them; a listener that throws or rejects is logged (reason and error name only) and ignored.
 */
export function notifyHermesReplaced(reason: HermesReplacedReason): void {
  replacements += 1;
  for (const listener of [...replacedListeners]) {
    const failed = (error: unknown) =>
      persistDebugLog('assistant-stack', 'hermes-replaced listener failed', {
        reason,
        error: errorName(error),
      });
    try {
      void Promise.resolve(listener(reason)).catch(failed);
    } catch (error) {
      failed(error);
    }
  }
}

/** Runs `listener` before the stack's `up` in a start. Returns an unsubscribe function. */
export function onBeforeStackUp(listener: BeforeStackUpListener): () => void {
  beforeUpListeners.add(listener);
  return () => void beforeUpListeners.delete(listener);
}

/** Awaits the before-`up` listeners in registration order. The first rejection propagates. */
export async function runBeforeStackUp(): Promise<void> {
  for (const listener of [...beforeUpListeners]) await listener();
}
