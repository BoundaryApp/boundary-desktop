import type { CrashReportsView } from '../shared/crashReports';
import { errorName } from '../shared/utils/errorText';

/** The parts of `@sentry/electron/renderer` used here. */
export interface RendererCrashSdk {
  init(options: object): void;
  captureException(error: unknown, hint: { mechanism: { type: string; handled: boolean } }): unknown;
}

const MAX_HELD = 5;

let sdk: RendererCrashSdk | null = null;
/** Render errors caught before startup knows whether reports are on. Null once it knows. */
let held: unknown[] | null = [];

export function resetCrashReportsForTests(): void {
  sdk = null;
  held = [];
}

function send(target: RendererCrashSdk, error: unknown): void {
  target.captureException(error, { mechanism: { type: 'react.error_boundary', handled: false } });
}

/**
 * Reports an error a React error boundary caught, which the SDK's own handlers never see. Does
 * nothing when reports are off.
 */
export function reportRenderError(error: unknown): void {
  if (sdk) send(sdk, error);
  else if (held && held.length < MAX_HELD) held.push(error);
}

/**
 * Starts the renderer's Sentry SDK when main started its own this launch. The renderer passes no
 * options: its events go to main over IPC, and main's beforeSend scrubs them.
 */
export async function startRendererCrashReports(
  bridge: { get(): Promise<CrashReportsView> } | undefined,
  load: () => Promise<RendererCrashSdk>,
): Promise<void> {
  try {
    if (!bridge) return;
    const view = await bridge.get();
    if (!view.active) return;
    const loaded = await load();
    loaded.init({});
    sdk = loaded;
    for (const error of held ?? []) send(loaded, error);
  } catch (error) {
    console.error('[renderer] crash reports did not start:', errorName(error));
  } finally {
    held = null;
  }
}
