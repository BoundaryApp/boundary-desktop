/**
 * Ties a bridge call to the chat turn that made it. Hermes sends no chat id with an MCP call
 * (CR 0054 R2 asks for one), so main matches the call to the `tool.start` event it saw for the
 * same tool with the same `command` and `cwd`, a few seconds earlier. When two chats started an
 * identical call the match is ambiguous and neither gets it: never guess.
 */
import path from 'node:path';

/** How long after its `tool.start` a bridge call can still claim it. */
const ATTRIBUTION_WINDOW_MS = 10_000;

interface Started {
  sessionId: string;
  turnKey: string;
  command: string;
  /** Absent when Hermes's `tool.start` carried no cwd; the bridge then ran the call in the home folder. */
  cwd: string | undefined;
  at: number;
}

/**
 * `write_file`'s `tool.start` carries only `suggested_name` (the path is chosen later in the Save
 * dialog), so its attribution key is the name: both sides pass this as the call's `command`, with
 * no cwd.
 */
export function writeFileAttributionCommand(suggestedName: string): string {
  return `write_file ${path.basename(suggestedName.trim())}`;
}

/**
 * Both sides of a match in the form the bridge runs them: the command trimmed, an absolute cwd
 * resolved (`a/../b`, a trailing slash). A relative cwd is kept as given; the bridge refuses it.
 */
function normalised(args: { command: string; cwd?: string }): { command: string; cwd: string | undefined } {
  const cwd = args.cwd || undefined;
  return { command: args.command.trim(), cwd: cwd && path.isAbsolute(cwd) ? path.resolve(cwd) : cwd };
}

export class HostCallAttribution {
  private started: Started[] = [];
  private readonly home: string;

  constructor(home: string) {
    this.home = path.resolve(home);
  }

  noteStart(sessionId: string, turnKey: string, args: { command: string; cwd?: string }, at: number): void {
    this.started = this.started.filter((s) => at - s.at <= ATTRIBUTION_WINDOW_MS);
    this.started.push({ sessionId, turnKey, ...normalised(args), at });
  }

  /**
   * The turn whose `tool.start` matches, consumed so no other call takes it. `tool.start` and the
   * bridge call arrive on separate sockets, so a caller that gets null may try once more later.
   */
  claim(args: { command: string; cwd: string }, at: number): { sessionId: string; turnKey: string } | null {
    this.started = this.started.filter((s) => at - s.at <= ATTRIBUTION_WINDOW_MS);
    const want = normalised(args);
    const matches = this.started.filter(
      (s) => s.command === want.command && (s.cwd ?? this.home) === (want.cwd ?? this.home) && s.at <= at
    );
    if (matches.length === 0) return null;
    const first = matches[0];
    if (matches.some((m) => m.sessionId !== first.sessionId)) return null;
    this.started.splice(this.started.indexOf(first), 1);
    return { sessionId: first.sessionId, turnKey: first.turnKey };
  }
}
