import type { CrashReportsView } from '../shared/crashReports';
import { errorName } from '../shared/utils/errorText';

/**
 * Starts the renderer's Sentry SDK when main started its own this launch. The renderer passes no
 * options: its events go to main over IPC, and main's beforeSend scrubs them.
 */
export async function startRendererCrashReports(
  bridge: { get(): Promise<CrashReportsView> } | undefined,
  load: () => Promise<{ init(options: object): void }>,
): Promise<void> {
  if (!bridge) return;
  try {
    const view = await bridge.get();
    if (!view.active) return;
    const sentry = await load();
    sentry.init({});
  } catch (error) {
    console.error('[renderer] crash reports did not start:', errorName(error));
  }
}
