/** Whether to run the checks meant for whoever writes the call. False where `process` is missing. */
export function isDevelopment(): boolean {
  try {
    // Kept whole: bundlers replace this exact expression, and there is no `process` to test for.
    return process.env.NODE_ENV !== "production"
  } catch {
    return false
  }
}
