import type { BrowserRelayConfig } from './browserRelay';
import type { ToolCallResult } from './mcpProtocol';
import type { HostToolDefinition } from './toolCatalog';
import type { KeysRequestLine } from './keysProxy';
import type { IntegrationKeyBinding } from '../../../shared/types/integrationKeys';

/** Which conditional tools `tools/list` includes (`listedHostTools`). */
export interface HostToolListing {
  offerCalendarSetup: boolean;
  providerSignup: boolean;
  agentAppAccess: boolean;
  /** `host_run`: the feature flag is on and the Computer access level isn't Off (ADR 0077 phase 1). */
  hostRun: boolean;
  /** `propose_plan` and `finish_step`: step plans are switched on (ADR 0086). */
  stepPlans: boolean;
}

/**
 * Messages between main and the bridge utilityProcess. Tokens travel only in `start`, over the
 * parent port, never in argv or the environment.
 */

export type MainToBridge =
  | {
      type: 'start';
      mcpToken: string;
      browserToken: string;
      /** The credential client's accepted tokens (ADR 0065). */
      credentialTokens: string[];
      mcpPort?: number;
      browserPort?: number;
      browser: BrowserRelayConfig;
      listing: HostToolListing;
      /** An MCP session quiet for this long no longer counts as a connected Hermes client. */
      sessionIdleMs: number;
    }
  /** Answers a `tool-call` or a `calendar-tool-call`. */
  | { type: 'tool-result'; id: number; result: ToolCallResult }
  /** Calendar token → agent slug for the `/calendar` route. Replaces the whole map. */
  | { type: 'calendar-tokens'; tokens: Record<string, string> }
  | { type: 'calendar-tool-list-result'; id: number; tools: HostToolDefinition[] }
  /** The credential client's accepted tokens after a rotation or the end of its grace. Replaces the list. */
  | { type: 'credential-tokens'; tokens: string[] }
  /** Integration keys for the `/keys/` route (ADR 0082). Replaces the whole list. */
  | { type: 'integration-keys'; bindings: IntegrationKeyBinding[] }
  | { type: 'browser-config'; browser: BrowserRelayConfig }
  | { type: 'tool-listing'; listing: HostToolListing }
  | { type: 'browser-open'; id: number }
  | { type: 'browser-status'; id: number }
  | { type: 'browser-allow-relaunch' }
  /** `reason` answers tool calls still in flight. */
  | { type: 'stop'; reason?: string };

export type BridgeToMain =
  | { type: 'ready'; mcpPort: number; browserPort: number }
  | { type: 'start-failed'; error: string }
  | { type: 'tool-call'; id: number; name: string; args: Record<string, unknown> }
  | { type: 'calendar-tool-call'; id: number; agent: string; name: string; args: Record<string, unknown> }
  /** `tools/list` on `/calendar`: main answers from the agent's access at the time. */
  | { type: 'calendar-tool-list'; id: number; agent: string }
  | { type: 'browser-open-result'; id: number; error?: string }
  | { type: 'browser-status-result'; id: number; running: boolean; clients: number }
  /** How many Hermes clients (live MCP sessions that have listed the tools) are connected now. */
  | { type: 'hermes-clients'; count: number }
  /** One forwarded or refused `/keys/` request, for the audit log. Metadata only. */
  | { type: 'keys-request'; line: KeysRequestLine }
  | { type: 'stopped' }
  | { type: 'log'; message: string; data?: Record<string, unknown> };
