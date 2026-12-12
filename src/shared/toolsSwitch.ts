/**
 * The composer's Tools switch, when off, as one turn's context. Hermes v0.23.2 has no way to turn
 * tools off for one session: `tools.configure` with a `session_id` saves the change to the
 * profile's `config.yaml`, so every chat on that profile loses its tools, and it rebuilds the
 * session's agent with an empty history. Until CR 0054 R1 gives a per-session scope, the switch
 * asks the model not to call tools for that message; Hermes still offers them.
 *
 * The pool's dev echo stand-in looks for this exact text, so test packages can see the note arrive.
 */
export const TOOLS_OFF_TURN_CONTEXT =
  'Tools are switched off for this message only. Answer it without calling any tools.';
