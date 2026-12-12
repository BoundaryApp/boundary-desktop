/**
 * Whether a picked microphone or camera that failed to open should give way to the default one:
 * only when the picked device is gone, such as unplugged since it was chosen. A device that is
 * busy or refused stays failed, so the join sheet's preview and the call open the same device.
 */
export function fallsBackToDefault(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name;
  return name === 'OverconstrainedError' || name === 'NotFoundError';
}

/**
 * One microphone or camera stream, or null when it can't be opened. A picked device that is gone
 * gives way to the default by the rule above. Asking macOS for access is the caller's job.
 */
export async function openMedia(kind: 'audio' | 'video', deviceId?: string | null): Promise<MediaStream | null> {
  const open = (constraint: boolean | MediaTrackConstraints) =>
    navigator.mediaDevices.getUserMedia(kind === 'audio' ? { audio: constraint } : { video: constraint });
  try {
    return await open(deviceId ? { deviceId: { exact: deviceId } } : true);
  } catch (error) {
    if (!deviceId || !fallsBackToDefault(error)) return null;
  }
  try {
    return await open(true);
  } catch {
    return null;
  }
}
