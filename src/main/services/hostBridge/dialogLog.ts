/** Writes one line to Boundary's debug log under `area`. */
type DebugLog = (area: string, message: string, data: Record<string, unknown>) => void;

/**
 * Runs a host tool's native dialog with a debug log line when it opens and one when it closes.
 * The lines carry the tool name and whether anything was chosen, never what. The test runs' Stop
 * checks wait on the first one, since no other signal says the dialog is up.
 */
export async function loggedDialog<T>(
  log: DebugLog,
  tool: 'pick_files' | 'write_file',
  show: () => Promise<T>,
  chosen: (result: T) => boolean
): Promise<T> {
  log('host-bridge', 'dialog open', { tool });
  let picked = false;
  try {
    const result = await show();
    picked = chosen(result);
    return result;
  } finally {
    log('host-bridge', 'dialog closed', { tool, picked });
  }
}
