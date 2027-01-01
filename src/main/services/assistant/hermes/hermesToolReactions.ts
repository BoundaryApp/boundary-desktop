import { extractPathsFromToolArgs } from '../../../../shared/hermesToolPaths';
import { sendEvent as send, type EventContents } from '../../../ipc';
import { buildCodingAccessRequest, isCodingTaskTool } from '../coding/codingAccessRequests';
import { mcpToolObject } from '../coding/codingToolResult';
import { holdCodingAccessRequest } from '../coding/pendingCodingAccess';
import { conversationProjectId } from './hermesChatProjects';
import { noteStagedSkillWrite } from './hermesSkillWrites';

/** Hermes's Bitwarden plugin tool for a login the agent can't reach (stack addons/bitwarden/addon.json). */
const BITWARDEN_REQUEST_TOOL = 'bitwarden_request_access';

/** A `tool.start` or `tool.complete` payload, with the defaults the chat shows for missing fields. */
export interface ToolPayload {
  toolId: string;
  name: string;
  args: Record<string, unknown> | undefined;
  paths: string[];
  summary: string | undefined;
  resultText: string | undefined;
  /** The tool's output, parsed as JSON when it parses. Hermes sends it outside verbose mode too. */
  result: unknown;
  durationSec: number | undefined;
}

/** Reads a tool event's payload. `toolTurn` names a tool Hermes sent without an id. */
export function toolPayload(raw: unknown, toolTurn: number): ToolPayload {
  const payload = raw as
    | {
        tool_id?: string;
        name?: string;
        args?: Record<string, unknown> | null;
        duration_s?: unknown;
        summary?: string | null;
        result_text?: string | null;
        result?: unknown;
      }
    | undefined;
  const args = payload?.args ?? undefined;
  return {
    toolId: payload?.tool_id || `tool-${toolTurn}`,
    name: payload?.name ?? 'tool',
    args,
    paths: extractPathsFromToolArgs(args ?? null),
    summary: payload?.summary ?? undefined,
    resultText: payload?.result_text ?? undefined,
    result: payload?.result,
    durationSec: typeof payload?.duration_s === 'number' ? payload.duration_s : undefined,
  };
}

/**
 * A turn's tool calls that started and haven't completed. Hermes sends `tool_id` on
 * `tool.start` and `tool.complete`; when it leaves it out or sends it empty, a complete closes the
 * oldest open call of the same tool name, so parallel calls keep the keys their starts got (`tool-<n>`).
 */
export class OpenToolCalls {
  private readonly open: Array<{ toolId: string; name: string }> = [];

  /** The tool that started last and still runs, or null. */
  get running(): string | null {
    return this.open.at(-1)?.name ?? null;
  }

  start(tool: Pick<ToolPayload, 'toolId' | 'name'>): void {
    this.open.push({ toolId: tool.toolId, name: tool.name });
  }

  /** The key of the call a `tool.complete` payload closes; `fallback` when none is open. */
  complete(raw: unknown, fallback: string): string {
    const payload = raw as { tool_id?: string; name?: string } | undefined;
    const toolId = payload?.tool_id || null;
    const name = payload?.name ?? 'tool';
    const index = this.open.findIndex((call) => (toolId ? call.toolId === toolId : call.name === name));
    const closed = index >= 0 ? this.open.splice(index, 1)[0] : null;
    return toolId ?? closed?.toolId ?? fallback;
  }
}

export interface ToolCompleteContext {
  sender: EventContents;
  requestId: string;
  sessionId: string;
  /** The agent profile the turn runs in; null for the default profile. */
  profile?: string | null;
  /** The names of the tools this turn started, in order, this one included. */
  turnToolNames: readonly string[];
  /** The args this tool's `tool.start` carried, for a `tool.complete` without them. */
  startArgs?: Record<string, unknown>;
  tool: ToolPayload;
}

/**
 * A coding task outside the coding folders: ask the user, don't hint at make (ADR 0028 §9). The
 * request is held until answered, for a view that opens later.
 */
function askForCodingAccess({ sender, requestId, sessionId, tool }: ToolCompleteContext): void {
  // Hermes sends `result_text` only to verbose sessions, and capped; `result` always comes whole.
  const body = isCodingTaskTool(tool.name) ? mcpToolObject(tool.result) : null;
  const access = buildCodingAccessRequest({
    toolName: tool.name,
    resultText: body ? JSON.stringify(body) : (tool.resultText ?? tool.summary ?? null),
    args: tool.args ?? null,
    sessionId,
    requestId,
    projectId: conversationProjectId(sessionId),
  });
  if (access && holdCodingAccessRequest(access)) send(sender, 'coding-folders:access-request', access);
}

/** The agent asked for a Bitwarden login: show the request on Bitwarden's page (decision 30). */
function noteBitwardenRequest({ tool }: ToolCompleteContext): void {
  if (tool.name !== BITWARDEN_REQUEST_TOOL) return;
  void import('../../addons/bitwardenRuntime')
    .then((m): void => m.noteChatToolCall(tool.name))
    .catch((): void => undefined);
}

/** What Boundary does when a tool of a chat turn completes, beside showing it, in order. */
const TOOL_COMPLETE_REACTIONS: ReadonlyArray<(context: ToolCompleteContext) => void> = [
  askForCodingAccess,
  noteBitwardenRequest,
  noteStagedSkillWrite,
];

export function onToolComplete(context: ToolCompleteContext): void {
  for (const react of TOOL_COMPLETE_REACTIONS) react(context);
}
