import { broadcastSessionsChanged, emitHermesSessionsChanged } from './hermesSessionsChanged';
import type { GatewayEvent, JsonRpcGatewayClient } from './vendor';
import type { PromptSubmitStatus, RpcMethods } from './vendor/gateway-contract.generated';
import { BrowserWindow } from 'electron';
import { broadcast } from '../../windows';
import { getLoginSaves } from '../loginSaves/loginSavesRuntime';
import { persistDebugLog } from '../../../persistDebugLog';
import type {
  HermesChatMessage,
  HermesChatThreadSummary,
  HermesCompletePathItem,
  HermesChatContextBreakdown,
} from '../../../../shared/types/hermesChat';
import { BOUNDARY_SESSION_SOURCE } from '../hermesPlatformHint';
import { profileParam } from './hermesProfileParam';
import { listRunningTurns } from './hermesRunningTurns';
import { getStoredSessionAlias, setStoredSessionAlias } from './hermesAgentStore';
import { GatewayConnection, type GatewayConnectionState } from './hermesGatewayConnection';
import {
  GatewayServerRequests,
  type ApprovalClearedNotifier,
  type ApprovalNotifier,
  type ClarifyRequestNotifier,
  type CredentialRequestNotifier,
  type PendingApprovalAnswer,
} from './hermesServerRequests';
import { SessionIdMap, type StoredIdArchive } from './hermesSessionIdMap';
import { mapHistoryWindow, mapTranscriptMessages, type TranscriptRow } from './hermesTranscriptMap';
import { errorIdentity } from '../../../../shared/utils/errorText';

export { BOUNDARY_SESSION_SOURCE };
export type { GatewayConnectionState, StoredIdArchive };

type EventHandler = (event: GatewayEvent) => void;

export type HermesVaultMethod =
  | 'vault.list'
  | 'vault.sources'
  | 'vault.add'
  | 'vault.remove'
  | 'vault.unlock'
  | 'vault.lock'
  | 'vault.take';

/** MCP calls Boundary makes: calendar entries, tool reloads for calendars and the host bridge, and the test runs' server status. */
export type HermesMcpMethod = 'reload.mcp' | 'mcp.servers.status' | 'mcp.servers.remove';

/** How the gateway shows a running turn is alive. */
export interface TurnLiveness {
  /** Seconds between `turn.heartbeat` events while a turn runs; null when none are sent. */
  heartbeatS: number | null;
}

/**
 * A cron fire whose agent never ran. Before stack v0.3.19, Hermes committed the session before
 * the job's monitor or wake gate, and a gate that skipped the run left it untitled with no
 * messages (CR 0033). From v0.3.19 such a session is hidden from `session.list`, but rows left
 * by earlier fires aren't migrated, so this filter stays. A row without `message_count` (an
 * older stack) is kept.
 */
function isEmptyCronSession(s: { source?: string; message_count?: number }): boolean {
  return s.source?.trim().toLowerCase() === 'cron' && s.message_count === 0;
}

/**
 * Main's session with the Hermes gateway, over the dashboard WebSocket.
 *
 * This is the only module the rest of the app imports for the gateway. Behind it,
 * GatewayConnection owns the socket, GatewayServerRequests what Hermes asks the person,
 * SessionIdMap the runtime and stored ids, and hermesTranscriptMap.ts the transcript rows. The
 * RPC wrappers and `sessions.changed` are here.
 */
export class HermesGatewaySession {
  private readonly connection = new GatewayConnection({
    opened: () => this.requests.replayAfterOpen(),
    closed: () => this.requests.clearDropped(),
  });
  private readonly sessionIds = new SessionIdMap();
  private readonly requests = new GatewayServerRequests({
    connection: this.connection,
    // Looked up on each call, so a test's stand-in for `ensureConnected` reaches these requests too.
    ensureConnected: () => this.ensureConnected(),
    sessionIds: this.sessionIds,
    runningSessionIds: () => listRunningTurns().flatMap((turn) => turn.sessionIds),
  });

  constructor() {
    // Attached once: the client keeps them across every socket it opens.
    const { client } = this.connection;
    client.on('sessions.changed', () => {
      emitHermesSessionsChanged();
      broadcastSessionsChanged();
    });
    // Sent after `create_login` stores a login, and again after a regenerate (stack v0.3.25).
    client.on('vault.login_created' as never, (event: GatewayEvent) => getLoginSaves().loginCreated(event.payload));
  }

  get connectionState(): GatewayConnectionState {
    return this.connection.connectionState;
  }

  /** Called each time a dial opens a socket, the first one and every redial. Returns an unsubscribe. */
  onOpen(listener: () => void): () => void {
    return this.connection.onOpen(listener);
  }

  /** `cleared` hears of each approval that left main without an answer from the card, and why. */
  setApprovalNotifier(notifier: ApprovalNotifier | null, cleared: ApprovalClearedNotifier | null = null): void {
    this.requests.setApprovalNotifier(notifier, cleared);
  }

  setCredentialRequestNotifier(notifier: CredentialRequestNotifier | null): void {
    this.requests.setCredentialRequestNotifier(notifier);
  }

  /** `notifier` returns false when no window can show the questions. */
  setClarifyRequestNotifier(
    notifier: ClarifyRequestNotifier | null,
    cleared: ((rpcRequestId: string) => void) | null = null
  ): void {
    this.requests.setClarifyRequestNotifier(notifier, cleared);
  }

  setStoredIdArchive(archive: StoredIdArchive | null): void {
    this.sessionIds.setArchive(archive);
  }

  ensureConnected(): Promise<JsonRpcGatewayClient> {
    return this.connection.ensureConnected();
  }

  /**
   * Ask Hermes for approvals still waiting in its queue for these sessions and park them,
   * answered with `approval.respond`. An approval already parked live is kept as it is.
   */
  replayPendingApprovals(sessionIds: readonly string[]): Promise<void> {
    return this.requests.replayPendingApprovals(sessionIds);
  }

  respondPendingApproval(opts: PendingApprovalAnswer): Promise<void> {
    return this.requests.respondPendingApproval(opts);
  }

  ackApprovalReceived(opts: { sessionId: string; approvalRequestId: string }): Promise<void> {
    return this.requests.ackApprovalReceived(opts);
  }

  async createSessionWithSeed(opts?: {
    title?: string;
    messages?: HermesChatMessage[];
    /** Named Hermes profile; omit for the default / built-in Assistant. */
    profile?: string | null;
    /** Lineage for a branched chat (`parent_session_id`). */
    parentSessionId?: string;
    /** History budget in tokens (CR 0002 R1); DMs only. */
    historyBudget?: number;
    /** Out of `session.list` (a calibration turn, ADR 0056 §4); still resumable by id. */
    hidden?: boolean;
    /** Session context (stack `client_context`): a string sets it, null clears it, absent leaves it. */
    context?: string | null;
  }): Promise<string> {
    const client = await this.ensureConnected();
    const params: Record<string, unknown> = {
      source: BOUNDARY_SESSION_SOURCE,
    };
    if (opts?.historyBudget != null) {
      params.history_budget = opts.historyBudget;
    }
    if (opts?.title?.trim()) {
      params.title = opts.title.trim();
    }
    Object.assign(params, profileParam(opts?.profile));
    if (opts?.parentSessionId) {
      params.parent_session_id = opts.parentSessionId;
    }
    if (opts?.hidden) {
      params.hidden = true;
    }
    if (opts && opts.context !== undefined) {
      params.context = opts.context;
    }
    if (opts?.messages && opts.messages.length > 0) {
      params.messages = opts.messages.map((m) => ({
        role: m.role,
        content: m.content,
        text: m.content,
      }));
    }
    const result = (await client.request('session.create', params)) as {
      session_id?: string;
      id?: string;
      stored_session_id?: string | null;
    };
    const id = result.session_id ?? result.id;
    if (!id) {
      throw new Error('session.create returned no session id');
    }
    if (result.stored_session_id) this.sessionIds.link(id, result.stored_session_id);
    return id;
  }

  /** The stored id for a runtime id this client (or an earlier run) created or resumed; otherwise the id itself. */
  storedSessionId(sessionId: string): string {
    return this.sessionIds.stored(sessionId);
  }

  /** The latest runtime id this connection opened for a stored id, if any. */
  runtimeSessionId(storedId: string): string | null {
    return this.sessionIds.runtime(storedId);
  }

  /** `name` empty describes the default profile, which Hermes names `default` (it refuses no name). */
  async describeProfile(name: string): Promise<{ soul?: string | null }> {
    const client = await this.ensureConnected();
    return (await client.request('profiles.describe', { name: name.trim() || 'default' })) as {
      soul?: string | null;
    };
  }

  /** Create an independent Hermes profile (name + role/soul). */
  async createProfile(opts: {
    name: string;
    description?: string;
    soul?: string;
    mirrorCredentials?: boolean;
  }): Promise<void> {
    const client = await this.ensureConnected();
    await client.request('profiles.create', {
      name: opts.name,
      description: opts.description ?? null,
      soul: opts.soul ?? null,
      mirror_credentials: opts.mirrorCredentials !== false,
      // Calendar passwords stay with the agents given access (stack v0.3.3+, calendar spec).
      mirror_exclude: ['BOUNDARY_CALENDAR_*'],
      clone_from: null,
    });
  }

  /** Update a profile's soul and/or description; Hermes reports each section it applied. */
  async configureProfile(
    name: string,
    sections: { soul?: string; description?: string }
  ): Promise<{ ok: boolean }> {
    const client = await this.ensureConnected();
    const result = (await client.request('profiles.configure', { name, ...sections })) as {
      ok?: boolean;
    };
    return { ok: result.ok !== false };
  }

  /**
   * Turn toolsets on in the profile that owns a session (Hermes saves them in that profile's
   * `platform_toolsets.cli`). Hermes scopes the change to the profile only for a live session,
   * so a stored one is resumed (from `profile`) first. True when every name came back enabled.
   */
  async enableProfileToolsets(
    sessionId: string,
    names: string[],
    profile?: string | null
  ): Promise<boolean> {
    const client = await this.ensureConnected();
    const result = (await this.withLiveSession(
      sessionId,
      (id) => client.request('tools.configure', { action: 'enable', names, session_id: id }),
      profile
    )) as { enabled_toolsets?: string[] };
    const enabled = new Set(result.enabled_toolsets ?? []);
    return names.every((name) => enabled.has(name));
  }

  /**
   * Runs a slash command in a profile's home with no session (`command.dispatch` binds `profile`
   * when it gets no `session_id`; null is the launch profile). Used for `/skills
   * pending|diff|approve|reject` (CR 0055), which act on the profile's `pending/skills/` store.
   * Sent once: an approve whose reply was lost must not be sent again.
   */
  async dispatchProfileCommand(name: string, arg: string, profile: string | null): Promise<{ output: string }> {
    const client = await this.ensureConnected();
    const result = (await client.request('command.dispatch', {
      name,
      arg,
      ...profileParam(profile),
    })) as { output?: string | null };
    return { output: typeof result?.output === 'string' ? result.output : '' };
  }

  /** Vault RPCs (tui_gateway/methods_vault.py). Params may carry a secret: never log them. */
  async requestVault(method: HermesVaultMethod, params: Record<string, unknown>): Promise<unknown> {
    const client = await this.ensureConnected();
    return client.request(method, params);
  }

  /** MCP server calls. Params name servers and profiles only, never secrets. */
  async requestMcp<M extends HermesMcpMethod>(
    method: M,
    params: RpcMethods[M]['params']
  ): Promise<RpcMethods[M]['result']> {
    const client = await this.ensureConnected();
    return client.request<RpcMethods[M]['result']>(method, params as Record<string, unknown>);
  }

  /**
   * Have Hermes connect to the MCP servers its config names now. Without `confirm` it can answer
   * `confirm_required` and reload nothing.
   */
  async reloadMcp(): Promise<void> {
    await this.requestMcp('reload.mcp', { confirm: true });
  }

  /** Stored sessions, newest first; `profile` lists an agent profile's own db instead. */
  async listSessions(opts?: { profile?: string | null }): Promise<HermesChatThreadSummary[]> {
    const client = await this.ensureConnected();
    const result = (await client.request('session.list', {
      limit: 100,
      ...profileParam(opts?.profile),
    })) as {
      sessions?: Array<{
        id?: string;
        resolved_id?: string | null;
        title?: string;
        preview?: string;
        started_at?: number;
        last_active?: number;
        source?: string;
        cwd?: string | null;
        message_count?: number;
      }>;
    };
    const sessions = result.sessions ?? [];
    // Rows come most recently used first but say only when each chat started, so a chat was last
    // used no earlier than any chat below it.
    const usedSince: Array<number | null> = [];
    let latestBelow: number | null = null;
    for (let i = sessions.length - 1; i >= 0; i -= 1) {
      const own = sessions[i].last_active ?? sessions[i].started_at;
      if (typeof own === 'number') latestBelow = Math.max(own, latestBelow ?? own);
      usedSince[i] = latestBelow;
    }
    return sessions
      .map((s, i) => ({ s, activity: usedSince[i] }))
      .filter(({ s }) => !isEmptyCronSession(s))
      .map(({ s, activity }) => {
        const id = String(s.resolved_id || s.id || '');
        return {
          id,
          title: String(s.title || s.preview || 'Chat'),
          source:
            typeof s.source === 'string' && s.source.trim()
              ? s.source.trim()
              : undefined,
          updatedAt:
            activity != null ? new Date(activity * 1000).toISOString() : undefined,
          createdAt:
            typeof s.started_at === 'number'
              ? new Date(s.started_at * 1000).toISOString()
              : undefined,
          ...(typeof s.cwd === 'string' && s.cwd.trim() ? { cwd: s.cwd.trim() } : {}),
          ...(typeof s.message_count === 'number' ? { messageCount: s.message_count } : {}),
        };
      })
      .filter((s) => s.id);
  }

  /**
   * Attach to a stored session (WebUI / cold gateway rows). Prefer resume
   * messages when present; fall back to session.history.
   */
  async resumeSession(
    sessionId: string,
    opts?: {
      /** History budget in tokens (CR 0002 R1). Omitted keeps the session's stored one. */
      historyBudget?: number;
      /** The agent profile that stores the session; Hermes only finds it in that profile's db. */
      profile?: string | null;
      /** Skip the transcript (`omit_messages`) when the caller only needs the live session. */
      omitMessages?: boolean;
      /** Session context (stack `client_context`): a string sets it, null clears it, absent leaves it. */
      context?: string | null;
    }
  ): Promise<{
    sessionId: string;
    messages: HermesChatMessage[];
  }> {
    const client = await this.ensureConnected();
    const params: Record<string, unknown> = {
      session_id: sessionId,
      source: BOUNDARY_SESSION_SOURCE,
    };
    if (opts?.historyBudget != null) params.history_budget = opts.historyBudget;
    Object.assign(params, profileParam(opts?.profile));
    if (opts?.omitMessages) params.omit_messages = true;
    if (opts && opts.context !== undefined) params.context = opts.context;
    const result = (await client.request('session.resume', params)) as {
      session_id?: string;
      stored_session_id?: string | null;
      messages?: TranscriptRow[];
      messages_omitted?: boolean | null;
    };
    const runtimeId = result.session_id ?? sessionId;
    this.sessionIds.link(runtimeId, result.stored_session_id || sessionId);
    const messages =
      result.messages_omitted === true
        ? []
        : mapTranscriptMessages(result.messages ?? []);
    return { sessionId: runtimeId, messages };
  }

  async getSessionHistory(sessionId: string): Promise<HermesChatMessage[]> {
    const client = await this.ensureConnected();
    const result = (await client.request('session.history', {
      session_id: sessionId,
    })) as {
      messages?: TranscriptRow[];
    };
    return mapTranscriptMessages(result.messages ?? []);
  }

  async listProjects(): Promise<{
    projects: Array<{
      id: string;
      slug: string;
      name: string;
      primaryPath?: string | null;
      archived?: boolean;
    }>;
    activeId: string | null;
  }> {
    const client = await this.ensureConnected();
    const result = (await client.request('projects.list', {})) as {
      projects?: Array<{
        id?: string;
        slug?: string;
        name?: string;
        primary_path?: string | null;
        archived?: boolean;
      }>;
      active_id?: string | null;
    };
    const projects = (result.projects ?? [])
      .filter((p) => p?.id && p.slug)
      .map((p) => ({
        id: String(p.id),
        slug: String(p.slug),
        name: String(p.name ?? p.slug),
        primaryPath: p.primary_path ?? null,
        archived: Boolean(p.archived),
      }));
    return {
      projects,
      activeId: result.active_id ?? null,
    };
  }

  /**
   * Deletes a stored session and its transcript. Hermes refuses while the session is live on
   * this connection, so a live runtime session is closed first. The close is best-effort: a
   * runtime id Hermes no longer has (after a restart, say) mustn't stop the delete, which then
   * says whether the session is still live. Takes a runtime or stored id. A Hermes refusal of
   * the delete is thrown as its `JsonRpcGatewayError`. `profile` is the agent profile that
   * stores the session; Hermes deletes only from the profile named, else the default one.
   */
  async deleteSession(sessionId: string, opts?: { profile?: string | null }): Promise<void> {
    const client = await this.ensureConnected();
    const stored = this.storedSessionId(sessionId);
    const runtime = this.runtimeSessionId(stored);
    if (runtime) {
      try {
        await client.request('session.close', { session_id: runtime });
      } catch (err) {
        persistDebugLog('gateway', 'session.close before delete failed', { sessionId: stored, ...errorIdentity(err) });
      }
    }
    await client.request('session.delete', { session_id: stored, ...profileParam(opts?.profile) });
    this.sessionIds.forgetStored(stored);
  }

  /** Delete the project's database row. Its folder and files stay (ADR 0067 §2.5). */
  async deleteProject(id: string): Promise<void> {
    const client = await this.ensureConnected();
    await client.request('projects.delete', { id });
  }

  /**
   * Create a project row with one folder as its primary (ADR 0080 §3). Hermes refuses a folder
   * that is already another row's primary path (`projects_db.create_project`). Returns the id.
   */
  async createProject(project: { name: string; slug: string; path: string }): Promise<string> {
    const client = await this.ensureConnected();
    const result = (await client.request('projects.create', {
      name: project.name,
      slug: project.slug,
      folders: [project.path],
      primary_path: project.path,
      use: false,
    })) as { project?: { id?: string } | null };
    const id = result.project?.id;
    if (!id) throw new Error('projects.create returned no project');
    return String(id);
  }

  /** Add a folder to a project's row and make it the primary folder. */
  async addProjectFolder(id: string, path: string): Promise<void> {
    const client = await this.ensureConnected();
    await client.request('projects.add_folder', { id, path, is_primary: true });
  }

  /** Remove a folder from a project's row. Hermes re-points the primary when it was primary. */
  async removeProjectFolder(id: string, path: string): Promise<void> {
    const client = await this.ensureConnected();
    await client.request('projects.remove_folder', { id, path });
  }

  /** Rename a project's row; Hermes's `projects.update` leaves the fields it isn't given. */
  async renameProject(id: string, name: string): Promise<void> {
    const client = await this.ensureConnected();
    await client.request('projects.update', { id, name });
  }

  async setActiveProject(id: string | null): Promise<void> {
    const client = await this.ensureConnected();
    await client.request('projects.set_active', { id });
  }

  async setSessionCwd(sessionId: string, cwd: string): Promise<void> {
    const client = await this.ensureConnected();
    await client.request('session.cwd.set', {
      session_id: sessionId,
      cwd,
    });
  }

  /**
   * Renames a session. Hermes only titles a live session, so a stored id without a live one
   * on this connection is resumed first, without making it the current session.
   */
  async setSessionTitle(sessionId: string, title: string): Promise<void> {
    const client = await this.ensureConnected();
    await this.withLiveSession(sessionId, (id) =>
      client.request('session.title', { session_id: id, title })
    );
  }

  /**
   * Runs a session-scoped request against the live runtime for a session, resuming the stored
   * session first (without making it the current one) when this connection has no live one.
   */
  private async withLiveSession<T>(
    sessionId: string,
    run: (id: string) => Promise<T>,
    profile?: string | null
  ): Promise<T> {
    const client = await this.ensureConnected();
    const live = this.sessionIds.live(sessionId);
    if (live) {
      try {
        return await run(live);
      } catch {
        // The runtime id may have died with a Hermes restart; resume the stored one.
      }
    }
    const stored = this.storedSessionId(sessionId);
    const resumed = (await client.request('session.resume', {
      session_id: stored,
      source: BOUNDARY_SESSION_SOURCE,
      omit_messages: true,
      ...profileParam(profile),
    })) as { session_id?: string; stored_session_id?: string | null };
    const runtimeId = resumed.session_id ?? stored;
    this.sessionIds.link(runtimeId, resumed.stored_session_id || stored);
    return run(runtimeId);
  }

  /** The folder a session works in when it has no project (ADR 0024 §2). */
  async getDefaultCwd(): Promise<string> {
    const client = await this.ensureConnected();
    const result = (await client.request('projects.for_cwd', {})) as { cwd?: string };
    const cwd = typeof result.cwd === 'string' ? result.cwd.trim() : '';
    if (!cwd) throw new Error('projects.for_cwd returned no cwd');
    return cwd;
  }

  async completePath(params: {
    word?: string;
    cwd?: string;
    sessionId?: string;
  }): Promise<HermesCompletePathItem[]> {
    const client = await this.ensureConnected();
    const result = (await client.request('complete.path', {
      word: params.word ?? null,
      cwd: params.cwd ?? null,
      session_id: params.sessionId ?? null,
    })) as {
      items?: Array<{ text?: string; display?: string; meta?: string }>;
    };
    return (result.items ?? [])
      .map((item) => ({
        text: String(item.text ?? ''),
        display: item.display,
        meta: item.meta,
      }))
      .filter((item) => item.text);
  }

  /**
   * The tool names Hermes offers a chat, from `tools.show`: the live session's toolsets when this
   * connection has one for it, else what the gateway's profile config would build. Nothing is
   * resumed to ask. MCP tools come as `mcp__<server>__<tool>` (Hermes v0.23.2,
   * `tui_gateway/methods_tools.py`).
   */
  async listChatTools(sessionId: string | null): Promise<string[]> {
    const client = await this.ensureConnected();
    const live = sessionId ? this.sessionIds.live(sessionId) : null;
    const result = (await client.request('tools.show', live ? { session_id: live } : {})) as {
      sections?: Array<{ tools?: Array<{ name?: unknown }> }>;
    };
    const names = (result.sections ?? []).flatMap((section) =>
      (section.tools ?? []).flatMap((tool) => (typeof tool.name === 'string' && tool.name ? [tool.name] : []))
    );
    return [...new Set(names)];
  }

  async getContextBreakdown(sessionId: string): Promise<HermesChatContextBreakdown> {
    const client = await this.ensureConnected();
    const result = (await client.request('session.context_breakdown', {
      session_id: sessionId,
    })) as {
      categories?: Array<{ id?: string; label?: string; tokens?: number; color?: string }>;
      context_used?: number;
      context_max?: number;
      context_percent?: number;
      context_estimated?: boolean;
      model?: string;
      history_budget?: number | null;
      history_tokens?: number | null;
      history_first_row_id?: number | null;
      history_summarised?: boolean | null;
      context_files?: Array<{
        label?: string;
        path?: string;
        chars?: number;
        est_tokens?: number;
        loaded?: boolean;
        status?: string;
      }>;
    };
    return {
      categories: (result.categories ?? []).map((c) => ({
        id: String(c.id ?? ''),
        label: String(c.label ?? c.id ?? ''),
        tokens: Number(c.tokens ?? 0),
        color: c.color,
      })),
      contextUsed: Number(result.context_used ?? 0),
      contextMax: Number(result.context_max ?? 0),
      contextPercent: Number(result.context_percent ?? 0),
      contextEstimated: Boolean(result.context_estimated),
      model: result.model,
      contextFiles: (result.context_files ?? []).map((f) => ({
        label: String(f.label ?? ''),
        path: String(f.path ?? ''),
        chars: Number(f.chars ?? 0),
        estTokens: Number(f.est_tokens ?? 0),
        loaded: Boolean(f.loaded),
        status: String(f.status ?? ''),
      })),
      ...('history_budget' in result ? { history: mapHistoryWindow(result) } : {}),
    };
  }

  /**
   * The profile's configured turn limit, read the way Hermes does (`agent.max_turns`, then a
   * top-level `max_turns`). Null when unset, unlimited (0 or a word) or unreadable: Hermes has no
   * getter for the key alone, so this reads the whole config.
   */
  async getMaxTurns(profile?: string | null): Promise<number | null> {
    const client = await this.ensureConnected();
    try {
      const result = (await client.request('config.get', {
        key: 'full',
        ...profileParam(profile),
      })) as { config?: { agent?: { max_turns?: unknown } | null; max_turns?: unknown } | null };
      const value = result.config?.agent?.max_turns ?? result.config?.max_turns;
      // Hermes truncates to an int, and treats 0 or less as unlimited.
      const n = Math.trunc(
        typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN
      );
      if (Number.isFinite(n) && n > 0) return n;
    } catch {
      /* optional */
    }
    return null;
  }

  /** Subscribe to a gateway event. Works before the first connection and across redials. */
  on(event: string, handler: EventHandler): () => void {
    return this.connection.on(event, handler);
  }

  /**
   * No `profile`: a turn always runs on the profile that owns the session. Hermes ignored a
   * different one, and from stack v0.3.3 refuses it (`4081`), so sending it gains nothing.
   */
  async submitPrompt(
    sessionId: string,
    text: string,
    opts?: {
      /** Replace history from this durable user row onward (edit / retry). */
      truncate?: { rowId: number; confirmEmpty: boolean };
      /** `hidden`: Hermes stores the row typed so no client renders it (Continue). */
      displayKind?: 'hidden';
      /** Turn context: added to this turn's model input, never to `session.history`. */
      context?: string;
      /**
       * A queued message from the desktop's queue: on a busy session Hermes holds it and runs
       * it once the current turn releases, never redirecting or steering the live turn.
       */
      queued?: boolean;
    }
  ): Promise<{ status: PromptSubmitStatus | null }> {
    const client = await this.ensureConnected();
    const params: Record<string, unknown> = {
      session_id: sessionId,
      text,
    };
    if (opts?.displayKind) {
      params.display_kind = opts.displayKind;
    }
    if (opts?.context) {
      params.context = opts.context;
    }
    if (opts?.queued) {
      params.queued = true;
    }
    if (opts?.truncate) {
      params.truncate_before_row_id = opts.truncate.rowId;
      params.confirm_truncate = true;
      if (opts.truncate.confirmEmpty) params.confirm_empty_truncate = true;
    }
    const result = (await client.request('prompt.submit', params)) as { status?: unknown } | null;
    const status = result?.status;
    return { status: typeof status === 'string' ? (status as PromptSubmitStatus) : null };
  }

  /** How often the gateway sends `turn.heartbeat` while a turn runs (stack v0.3.3+). */
  async getTurnLiveness(): Promise<TurnLiveness> {
    const caps = await this.connection.getCapabilities(await this.ensureConnected());
    const every = Number(caps.turn_heartbeat_s);
    return {
      heartbeatS: caps.turn_heartbeat === true && Number.isFinite(every) && every > 0 ? every : null,
    };
  }

  /**
   * Where Hermes says a session stands ('working', 'waiting', 'idle', …), or null when it
   * is not live. Throws when the gateway cannot answer.
   */
  async getLiveStatus(sessionId: string, profile?: string | null): Promise<string | null> {
    const client = await this.ensureConnected();
    const result = (await client.request('session.live_status', {
      ...profileParam(profile),
      session_id: sessionId,
    })) as { status?: string; running?: boolean };
    return result.status ?? (result.running ? 'working' : 'idle');
  }

  /** Stop a session's turn and deny its parked approvals. Never dials. */
  cancelPrompt(sessionId: string): Promise<void> {
    return this.requests.cancelPrompt(sessionId);
  }

  dispose(): void {
    this.requests.dispose();
    this.connection.dispose();
  }
}

let sharedGateway: HermesGatewaySession | null = null;

/**
 * The app's one gateway session. Prompts go to every window (each shows only its open chat's),
 * and the stored-id archive is attached before anything connects, so both work from the first
 * chat list, not only after the first send.
 */
export function getHermesGatewaySession(): HermesGatewaySession {
  if (!sharedGateway) {
    sharedGateway = new HermesGatewaySession();
    sharedGateway.setStoredIdArchive({ get: getStoredSessionAlias, set: setStoredSessionAlias });
    sharedGateway.setApprovalNotifier(
      (event) => broadcast('hermes-chat:approval', event),
      (rpcRequestId, reason) => {
        // Ids and the reason only: the test runs' Stop checks count these.
        persistDebugLog('approval', 'cleared', { rpcRequestId, reason });
        broadcast('hermes-chat:approval-cleared', { rpcRequestId });
      }
    );
    sharedGateway.setCredentialRequestNotifier((event) => {
      if (!BrowserWindow.getAllWindows().some((win) => !win.isDestroyed())) return false;
      broadcast('hermes-chat:credential-request', event);
      return true;
    });
    sharedGateway.setClarifyRequestNotifier(
      (event) => {
        if (!BrowserWindow.getAllWindows().some((win) => !win.isDestroyed())) return false;
        broadcast('hermes-chat:clarify-request', event);
        return true;
      },
      (rpcRequestId) => broadcast('hermes-chat:clarify-cleared', { rpcRequestId })
    );
  }
  return sharedGateway;
}

/** Test helper — reset the singleton between unit tests. */
export function resetHermesGatewaySessionForTests(): void {
  sharedGateway?.dispose();
  sharedGateway = null;
}
