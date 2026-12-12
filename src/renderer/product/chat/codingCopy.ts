/**
 * What a coding grant lets the coding agent do (ADR 0028), worded once for every surface that
 * asks for one: the Allow coding popover, the add-folder and new-folder sheets, the in-chat
 * request and the new-project sheet. Each surface keeps its own heading and list markup and
 * shows the lines its step needs.
 *
 * Keep each line true of the code: the coding agent runs with every permission allowed, its
 * image has git but no Node toolchain, the `.env` scan runs when the grant is written, and one
 * coding agent serves every project.
 */
export const CODING_COPY = {
  /** The surface renders the folder's path after this. */
  editsIn: 'The coding agent can edit, create and delete files in',
  /** One line for surfaces that show a short summary instead of the list. */
  summary: 'The coding agent can edit files and run commands here without asking first.',
  commands: 'It can run commands there, such as git commit.',
  withoutAsking: 'It does both without asking first.',
  envHidden: 'Top-level .env files that are there when it gets access stay hidden from it.',
  everyProject:
    'One coding agent serves every project, so chats in your other projects can reach the folder too.',
  gitReversible: 'Git keeps every change reversible.',
  /** A note beside the button that makes the grant; no closing period. */
  restart: 'Restarts the coding agent, about 10 seconds',
} as const;

/** Hermes, unlike the coding agent, still asks before risky tool calls (ADR 0006). */
export function codingHermesAsksLine(agentName: string): string {
  return `${agentName} still asks before risky steps.`;
}
