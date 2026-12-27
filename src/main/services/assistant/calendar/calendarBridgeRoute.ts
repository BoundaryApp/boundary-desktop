import { persistDebugLog } from '../../../persistDebugLog';
import { registerCalendarRoute } from '../../hostBridge/hostBridgeService';
import type { ToolCallResult } from '../../hostBridge/mcpProtocol';
import type { HostToolDefinition } from '../../hostBridge/toolCatalog';
import { accessFor } from './accessFor';
import { macCalendarsSupported } from './calendarModel';
import { getMacCalendarAccount } from './calendarStore';
import { getMacCalendarHelper } from './macCalendarHelper';
import { callMacCalendarTool, listMacCalendarTools, MAC_CHANGE_TOOLS, MAC_READ_TOOLS } from './macCalendarTools';
import { errorName } from '../../../../shared/utils/errorText';

/** How the host bridge's `/calendar` server answers: the Mac calendars, per agent (ADR 0027). */

const CALENDAR_TOOL_NAMES: ReadonlySet<string> = new Set([...MAC_READ_TOOLS, ...MAC_CHANGE_TOOLS]);

/** The tool name for a log line. The agent chooses the name, so anything else is `unknown`. */
function loggedToolName(name: string): string {
  return CALENDAR_TOOL_NAMES.has(name) ? name : 'unknown';
}

/** Answer one call for `agent`. Never rejects: a failure is answered as the calendars not answering. */
async function answerCalendarCall(agent: string, name: string, args: Record<string, unknown>): Promise<ToolCallResult> {
  try {
    const result = await callMacCalendarTool(agent, name, args, {
      helper: getMacCalendarHelper(),
      account: getMacCalendarAccount,
    });
    persistDebugLog('calendars', 'calendar tool call', { agent, tool: loggedToolName(name), ok: !result.isError });
    return result;
  } catch (err) {
    persistDebugLog('calendars', 'calendar tool call failed', {
      agent,
      tool: loggedToolName(name),
      error: errorName(err),
    });
    return { content: [{ type: 'text', text: 'The calendars on this Mac couldn’t answer.' }], isError: true };
  }
}

/** The tools an agent sees on `/calendar`: none off macOS. An unreadable account lists none rather than leaving the bridge waiting. */
function calendarToolsFor(agent: string): HostToolDefinition[] {
  if (!macCalendarsSupported()) return [];
  try {
    return listMacCalendarTools(accessFor(getMacCalendarAccount()?.access, agent));
  } catch (err) {
    persistDebugLog('calendars', 'calendar tool list failed', { agent, error: errorName(err) });
    return [];
  }
}

/** Called once at registration, before the bridge starts. */
export function registerCalendarBridgeRoute(): void {
  registerCalendarRoute({ call: answerCalendarCall, list: calendarToolsFor });
}
