import { isRecord } from '../../../../shared/utils/isRecord';

function parsed(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * The object an MCP tool returned, from `tool.complete`'s `result`. Hermes wraps it as
 * `{ result: "<its JSON as text>" }`, or puts the object in `result` or `structuredContent`
 * when the text differs (`tools/mcp/handlers.py` `_render_call_tool_result`, Hermes v1.0.0).
 */
export function mcpToolObject(result: unknown): Record<string, unknown> | null {
  if (typeof result === 'string') {
    const outer = parsed(result);
    return outer ? mcpToolObject(outer) : null;
  }
  if (!isRecord(result)) return null;
  if (isRecord(result.structuredContent)) return result.structuredContent;
  if (isRecord(result.result)) return result.result;
  if (typeof result.result === 'string') return parsed(result.result);
  return 'result' in result ? null : result;
}
