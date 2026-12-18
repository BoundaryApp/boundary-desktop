
/**
 * Timers and limits shared by the conductor and the tester. All timers are injected, so tests use
 * fake timers. Constants join this file when their first consumer imports them.
 */

/** The tester ends the run after this long with no accepted call; paused while a card is open on the tester. */
export const SILENCE_MS = 120_000;
export const START_ANSWER_MS = 120_000;
/** How long the destructive warning card waits for an answer before it counts as Cancel. */
export const DESTRUCTIVE_ANSWER_MS = 120_000;
/** Approval and question cards. */
export const CARD_ANSWER_MS = 300_000;
/** Ready cards: the tester is asked to move to the screen, so a shorter wait than other cards. */
export const READY_ANSWER_MS = 120_000;
/** Most log probes one `logs.collect` call may name. */
export const MAX_PROBES_PER_CALL = 8;
/** The conductor resends a call that has no reply yet. */
export const CALL_RESEND_MS = 5_000;
/** The conductor pings each tester so a long host-side wait does not trip the tester's silence timer. */
export const HEARTBEAT_MS = 30_000;
/** Query and observe calls. */
export const QUERY_TIMEOUT_MS = 10_000;
/** How often an expect step checks again. */
export const EXPECT_POLL_MS = 1_000;
/** Default action timeout; a step's `timeout` overrides it. */
export const ACTION_TIMEOUT_MS = 30_000;
/** After an offline window's `back`, how long a tester's machine has to reconnect before its silence counts again. */
export const OFFLINE_GRACE_MS = 60_000;

