/**
 * The result of an IPC call that reports failure in its value rather than by rejecting:
 * `success`, an `error` message when it failed, and whatever fields `T` adds. Main registers
 * these channels with `handleResult`, so a handler that throws still resolves to
 * `{ success: false, error }`.
 */
export type IpcResult<T extends object = object> = { success: boolean; error?: string } & T;

/**
 * An IpcResult whose arms are told apart by `success`: `T`'s fields when it succeeded, an
 * `error` message when it failed. Use it when a caller should read `T` only after checking
 * `success`. Channels with this result register with `handleResult` too. The project is not
 * strict, so only `success === false` or `'error' in result` narrows to the failure arm.
 */
export type IpcOutcome<T extends object = object> = ({ success: true } & T) | { success: false; error: string };
