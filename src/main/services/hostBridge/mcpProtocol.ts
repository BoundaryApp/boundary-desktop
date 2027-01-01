import { isHostToolName, listedHostTools, type HostToolDefinition } from './toolCatalog';
import { APP_NAME } from '../../../shared/buildIdentity';
import { isRecord } from '../../../shared/utils/isRecord';

/**
 * The slice of MCP the host bridge speaks: Streamable HTTP with POST and DELETE, one JSON-RPC message per
 * request, answered with `application/json` (no SSE stream). `bridgeServer` issues an
 * `mcp-session-id` on `initialize` and ends the session on DELETE. That is enough for
 * initialize, ping, tools/list and tools/call, and keeps the security-critical surface small.
 */

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const FALLBACK_PROTOCOL_VERSION = '2025-06-18';

const SERVER_INFO = { name: 'boundary-host', version: '0.1.0' };

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface ToolCallResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

export type CallTool = (name: string, args: Record<string, unknown>) => Promise<ToolCallResult>;
export type ListTools = () => readonly HostToolDefinition[] | Promise<readonly HostToolDefinition[]>;

/** `undefined` means the message was a notification and gets no response body. */
export type McpReply = { status: number; body?: unknown };

const JSON_RPC_ERRORS = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
} as const;

function error(id: JsonRpcRequest['id'], code: number, message: string): McpReply {
  return { status: 200, body: { jsonrpc: '2.0', id: id ?? null, error: { code, message } } };
}

function result(id: JsonRpcRequest['id'], value: unknown): McpReply {
  return { status: 200, body: { jsonrpc: '2.0', id, result: value } };
}

export function parseJsonRpc(raw: string): JsonRpcRequest | McpReply {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 400, body: { jsonrpc: '2.0', id: null, error: { code: JSON_RPC_ERRORS.parse, message: 'Parse error' } } };
  }
  if (Array.isArray(parsed)) {
    return { status: 400, body: { jsonrpc: '2.0', id: null, error: { code: JSON_RPC_ERRORS.invalidRequest, message: 'Batches are not supported' } } };
  }
  const msg = parsed as Partial<JsonRpcRequest>;
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return { status: 400, body: { jsonrpc: '2.0', id: null, error: { code: JSON_RPC_ERRORS.invalidRequest, message: 'Invalid request' } } };
  }
  return msg as JsonRpcRequest;
}

export function isReply(value: JsonRpcRequest | McpReply): value is McpReply {
  return 'status' in value;
}

export async function handleMcpMessage(
  msg: JsonRpcRequest,
  callTool: CallTool,
  listTools: ListTools = () => listedHostTools({ offerCalendarSetup: false, agentAppAccess: false, providerSignup: false, hostRun: false, stepPlans: false }),
  /** Names refused here, before main sees them. The calendar route leaves this to main. */
  isKnownTool: (name: string) => boolean = isHostToolName
): Promise<McpReply> {
  const isNotification = msg.id === undefined;
  if (isNotification) {
    // notifications/initialized, notifications/cancelled, …: nothing to do.
    return { status: 202 };
  }

  switch (msg.method) {
    case 'initialize': {
      const requested = msg.params?.protocolVersion;
      const protocolVersion =
        typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : FALLBACK_PROTOCOL_VERSION;
      return result(msg.id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions:
          `Tools that act on the user's own computer through ${APP_NAME}. Each one may ask the user ` +
          `to approve it in ${APP_NAME} first.`,
      });
    }
    case 'ping':
      return result(msg.id, {});
    case 'tools/list':
      return result(msg.id, { tools: await listTools() });
    case 'tools/call': {
      const name = msg.params?.name;
      const args = msg.params?.arguments ?? {};
      if (typeof name !== 'string' || !isRecord(args)) {
        return error(msg.id, JSON_RPC_ERRORS.invalidParams, 'tools/call needs a name and an arguments object');
      }
      // Any tool in the catalog, listed now or not: a Hermes that hasn't reconnected since the
      // listing changed may still call offer_setup, and main answers that itself.
      if (!isKnownTool(name)) {
        return error(msg.id, JSON_RPC_ERRORS.invalidParams, `Unknown tool: ${name}`);
      }
      return result(msg.id, await callTool(name, args));
    }
    default:
      return error(msg.id, JSON_RPC_ERRORS.methodNotFound, `Method not found: ${msg.method}`);
  }
}
