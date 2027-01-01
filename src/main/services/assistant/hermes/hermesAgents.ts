import fs from 'node:fs';
import { getStoredHermesProject } from './hermesProjectStore';
import { shell } from 'electron';
import type { HermesChatThreadSummary } from '../../../../shared/types/hermesChat';
import {
  type AgentProfile,
  type HermesAgentCreatePayload,
  type HermesAgentCreateResult,
  type HermesAgentsListResult,
  type HermesAgentSoulPayload,
  type HermesAgentUpdatePayload,
  type HermesAgentUpdateResult,
  type HermesAgentSoulResult,
  type HermesAgentSoulTextResult,
  type HermesAgentSaveSoulPayload,
  type HermesAgentSaveSoulResult,
  agentSlugFromDisplayName,
  BUILTIN_ASSISTANT_SLUG
} from '../../../../shared/types/hermesAgentTypes';
import {
  builtinAgentName,
  clashesWithBuiltinAgent,
} from '../../../../shared/hermesAgentIdentity';
import { uniqueSlug } from '../../../../shared/utils/slug';
import { newestFirst } from '../../../../shared/utils/sort';
import { getStackFiles } from '../../stackHost/activeStack';
import { resolveActiveAssistantDataRoot } from '../resolveAssistantRoot';
import { createHash } from 'node:crypto';
import {
  excerptSoul,
  hasLegacyAppSections,
  readSoulFile,
  resolveSoulFilePath,
  rewriteSoulIdentity,
  soulFileRel,
  soulForRole,
} from './agentSoul';
import { channelForSession } from './hermesChannels';
import { getHermesGatewaySession } from './hermesGatewaySession';
import { agentThreadOf, conversationKindFor } from './hermesSessionIds';
import { listAgentThreads } from '../../../../shared/agentThreads';
import {
  getSessionAgentSlug,
  getSessionChannelId,
  getOrchestratorRecord,
  getProjectAgentMembership,
  getAgentThreadMaps,
  forgetDeletedAgent,
  getStoredAgent,
  listDeletedAgents,
  listStoredAgents,
  noteAgentMade,
  setSessionAgentSlug,
  setSessionChannelId,
  upsertStoredAgent,
  getStoredChannel,
  listStoredChannels,
} from './hermesAgentStore';
import { agentHeld } from './hermesRunningTurns';
import { createSerialQueue } from '../../../../shared/utils/serialQueue';
import { hasStackCapability, stackCapabilityRefusal } from '../../stackHost/capabilities';
import { errorIdentity, errorText } from '../../../../shared/utils/errorText';
import { profileDirRel, readHermesProfileFolder } from './hermesProfilePaths';
import type { IpcResult } from '../../../../shared/ipc/result';
import { persistDebugLog } from '../../../persistDebugLog';

export const RESERVED_SLUGS = new Set([
  BUILTIN_ASSISTANT_SLUG,
  'hermes',
  'browser',
  'api-server',
  'default',
]);

/** Relative to the stack's `data` folder. */
export const REGISTRY_REL = 'hermes/agents/registry.json';

/**
 * Agents in Hermes's registry.json. Async: the agent list asks for this often, and a local
 * stack's data sits under ~/Documents, where a blocking read on the main thread can wait on a
 * macOS permission check.
 */
async function readRegistryAgents(): Promise<AgentProfile[]> {
  try {
    let text: string | null;
    try {
      text = await getStackFiles().readText('data', REGISTRY_REL);
    } catch {
      return [];
    }
    if (text === null) return [];
    const raw = JSON.parse(text) as {
      agents?: Array<{
        name?: string;
        display_name?: string;
        role?: string;
        created_at?: string;
      }>;
    };
    const rows = Array.isArray(raw.agents) ? raw.agents : [];
    return rows
      .filter((a) => typeof a?.name === 'string' && a.name.trim())
      .map((a) => {
        const slug = a.name!.trim();
        const displayName = (a.display_name ?? slug).trim() || slug;
        return {
          slug,
          displayName,
          handle: displayName,
          role: (a.role ?? '').trim() || 'Specialist on this machine.',
          builtIn: false,
          createdAt: a.created_at ?? new Date().toISOString(),
        } satisfies AgentProfile;
      })
      .filter((a) => !RESERVED_SLUGS.has(a.slug) || a.slug === BUILTIN_ASSISTANT_SLUG);
  } catch {
    return [];
  }
}

/** Registry writes run one at a time, so a create and an update can't drop each other's row. */
const registryQueue = createSerialQueue();

/** Adds or updates the agent's row in registry.json. Async for the same reason as the read. */
function upsertRegistry(agent: AgentProfile): Promise<void> {
  return registryQueue(async () => {
    try {
      const files = getStackFiles();
      let data: { agents: Array<Record<string, unknown>> } = { agents: [] };
      let text: string | null = null;
      try {
        text = await files.readText('data', REGISTRY_REL);
      } catch {
        text = null;
      }
      if (text !== null) {
        try {
          const parsed = JSON.parse(text) as { agents?: Array<Record<string, unknown>> };
          if (Array.isArray(parsed.agents)) {
            data = { agents: parsed.agents };
          }
        } catch {
          data = { agents: [] };
        }
      }
      const idx = data.agents.findIndex((a) => a.name === agent.slug);
      const row = {
        name: agent.slug,
        display_name: agent.displayName,
        role: agent.role,
        created_at: agent.createdAt,
        transports: {},
      };
      if (idx >= 0) {
        data.agents[idx] = { ...data.agents[idx], ...row };
      } else {
        data.agents.push(row);
      }
      await files.writeText('data', REGISTRY_REL, `${JSON.stringify(data, null, 2)}\n`);
    } catch {
      /* registry is best-effort — electron-store is source of truth for UI */
    }
  });
}

/** Counts removals, so a list that read the registry before one reads it again. */
let registryRemovals = 0;

/** Takes a deleted agent's row out of registry.json. Throws when the file can't be read or written. */
export function removeFromRegistry(slug: string): Promise<void> {
  return registryQueue(async () => {
    const files = getStackFiles();
    const text = await files.readText('data', REGISTRY_REL);
    if (text === null) return;
    let data: { agents?: Array<{ name?: unknown }> };
    try {
      data = JSON.parse(text) as typeof data;
    } catch {
      return; // Nothing reads agents from it either.
    }
    if (!Array.isArray(data?.agents)) return;
    const agents = data.agents.filter((a) => typeof a?.name !== 'string' || a.name.trim() !== slug);
    if (agents.length === data.agents.length) return;
    await files.writeText('data', REGISTRY_REL, `${JSON.stringify({ ...data, agents }, null, 2)}\n`);
    registryRemovals += 1;
  });
}

async function mergeAgents(): Promise<AgentProfile[]> {
  let registry: AgentProfile[];
  let removals: number;
  do {
    removals = registryRemovals;
    registry = await readRegistryAgents();
  } while (removals !== registryRemovals);
  const stored = listStoredAgents();
  const bySlug = new Map(stored.map((a) => [a.slug, a]));
  for (const reg of registry) {
    if (!bySlug.has(reg.slug)) {
      bySlug.set(reg.slug, reg);
      upsertStoredAgent(reg);
      // Made again outside Boundary under a deleted agent's name.
      forgetDeletedAgent(reg.slug);
      // Made outside Boundary since membership began: in no project until added to one.
      noteAgentMade(reg.slug, { ifStarted: true });
    }
  }
  const builtin = bySlug.get(BUILTIN_ASSISTANT_SLUG)!;
  const rest = [...bySlug.values()]
    .filter((a) => a.slug !== BUILTIN_ASSISTANT_SLUG)
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
  return [builtin, ...rest];
}

export async function listHermesAgents(): Promise<HermesAgentsListResult> {
  try {
    return {
      success: true,
      agents: await mergeAgents(),
      ...getAgentThreadMaps(),
      orchestratorSlug: getOrchestratorRecord()?.slug ?? null,
      projectAgents: getProjectAgentMembership(),
      deletedAgents: listDeletedAgents(),
    };
  } catch (err) {
    return {
      success: false,
      agents: listStoredAgents(),
      ...getAgentThreadMaps(),
      error: errorText(err),
    };
  }
}

/** A deleted agent's slug stays taken: its old channel replies are stored by slug. */
async function uniqueAgentSlug(base: string): Promise<string> {
  const deleted = listDeletedAgents().map((a) => a.slug);
  return uniqueSlug(base, [...(await mergeAgents()).map((a) => a.slug), ...deleted, ...RESERVED_SLUGS]);
}

/**
 * Annotate gateway/local threads with their owner and kind (ADR 0023).
 * Unmarked non-channel sessions (including Telegram, CLI and WebUI ones) are claimed for
 * the built-in agent and become Hermes chats. A personality's standing session is its DM;
 * any other session it owns is a side chat. Channels are always channels.
 */
export function annotateThreadsWithAgents(
  threads: HermesChatThreadSummary[]
): HermesChatThreadSummary[] {
  const threadMaps = getAgentThreadMaps();
  const channelsBySession = new Map(
    listStoredChannels().map((c) => [c.sessionId, c] as const)
  );
  const sorted = [...threads].sort(newestFirst);

  // Claim unmarked non-channel sessions for the built-in agent.
  for (const thread of sorted) {
    const channelId =
      getSessionChannelId(thread.id) ??
      channelsBySession.get(thread.id)?.id ??
      null;
    if (channelId) {
      if (!getSessionChannelId(thread.id)) {
        const ch = getStoredChannel(channelId) ?? channelsBySession.get(thread.id);
        if (ch) setSessionChannelId(thread.id, ch.id);
      }
      continue;
    }
    if (!getSessionAgentSlug(thread.id)) {
      setSessionAgentSlug(thread.id, BUILTIN_ASSISTANT_SLUG);
    }
  }

  return sorted.map((thread) => {
    const channel = channelForSession(thread.id);
    if (channel) {
      return {
        ...thread,
        agentSlug: BUILTIN_ASSISTANT_SLUG,
        kind: 'channel' as const,
        channelId: channel.id,
        channelSlug: channel.slug,
        // The room's own name, so a rename shows even before Hermes retitles its session.
        title: `#${channel.slug}`,
      };
    }
    const agentSlug = getSessionAgentSlug(thread.id) ?? BUILTIN_ASSISTANT_SLUG;
    const kind = conversationKindFor(thread.id, agentSlug, threadMaps);
    if (kind !== 'dm') return { ...thread, agentSlug, kind };
    // Which scope the agent's thread is for (quiet start decision 9). A thread whose project was
    // removed lists as a side chat of its agent, as other conversations of a removed project do.
    const scope = agentThreadOf(thread.id, threadMaps)?.scope ?? null;
    if (scope && !getStoredHermesProject(scope)) return { ...thread, agentSlug, kind: 'side' as const };
    return { ...thread, agentSlug, kind, agentScope: scope };
  });
}

/** The trimmed name, role and handle of a new or edited agent, or why they are refused. */
function agentFields(payload: {
  displayName: string;
  role: string;
  handle?: string;
}): { displayName: string; role: string; handle: string } | { error: string } {
  const displayName = payload.displayName.trim();
  const role = payload.role.trim();
  if (!displayName) return { error: 'Display name is required.' };
  if (!role) return { error: 'Role is required.' };
  const handle = (payload.handle?.trim() || displayName).replace(/^@/, '');
  const agents = listStoredAgents();
  if (clashesWithBuiltinAgent(displayName, agents) || clashesWithBuiltinAgent(handle, agents)) {
    return { error: `“${builtinAgentName(agents)}” is the built-in agent's name. Pick another.` };
  }
  return { displayName, role, handle };
}

/** Creates run one at a time, so two can't pick the same slug while the registry is read. */
const createQueue = createSerialQueue();

/** Runs `task` in the create queue, so no agent is created while it runs. */
export function runInAgentQueue<T>(task: () => Promise<T>): Promise<T> {
  return createQueue(task);
}

export function createHermesAgent(payload: HermesAgentCreatePayload): Promise<HermesAgentCreateResult> {
  return createQueue(() => createHermesAgentNow(payload));
}

async function createHermesAgentNow(
  payload: HermesAgentCreatePayload
): Promise<HermesAgentCreateResult> {
  const fields = agentFields(payload);
  if ('error' in fields) return { success: false, error: fields.error };
  const { displayName, role, handle } = fields;
  const baseSlug = agentSlugFromDisplayName(
    payload.handle?.trim() ? payload.handle.replace(/^@/, '') : displayName
  );
  if (RESERVED_SLUGS.has(baseSlug) && baseSlug !== BUILTIN_ASSISTANT_SLUG) {
    return { success: false, error: `Name “${baseSlug}” is reserved.` };
  }
  const slug = await uniqueAgentSlug(baseSlug);

  const agent: AgentProfile = {
    slug,
    displayName,
    handle,
    role,
    builtIn: false,
    createdAt: new Date().toISOString(),
  };

  try {
    const gateway = getHermesGatewaySession();
    await gateway.ensureConnected();
    await gateway.createProfile({
      name: slug,
      description: role,
      soul: payload.soul?.trim() ? payload.soul : soulForRole(displayName, role),
      mirrorCredentials: true,
    });
  } catch (err) {
    // Still register it: the profile may already exist, or the gateway may lag. Turns route to
    // the profile and surface their own errors.
    if (!/already|exists/i.test(errorText(err))) {
      persistDebugLog('agents', 'profile create failed', { slug, ...errorIdentity(err) });
    }
  }

  await registerNewAgent(agent);
  // Agents are made at Home and added to projects one at a time (quiet start decision 8).
  noteAgentMade(agent.slug);

  // No DM yet: the first message sent to the agent starts it and claims it (claimNewSession).
  // An empty session made now would not be stored by Hermes, so it could not be resumed later.
  return { success: true, agent };
}

/** Stores a new agent's record and registry row, then writes its profile's limits and MCP servers. */
async function registerNewAgent(agent: AgentProfile): Promise<void> {
  const { slug } = agent;
  upsertStoredAgent(agent);
  await upsertRegistry(agent);

  // The stack's bootstrap never sees this profile, so it has no model limits or MCP servers
  // (OpenCode and the rest) unless Boundary writes them. Imported lazily: the stack service is heavy.
  void import('../AssistantStackService')
    .then(({ setUpNewHermesProfile }) => setUpNewHermesProfile(slug))
    .catch((err) => {
      persistDebugLog('agents', 'new profile setup failed', { slug, ...errorIdentity(err) });
    });
}

export type ExportedAgentCreate =
  | { kind: 'created'; agent: AgentProfile }
  | { kind: 'exists' }
  | { kind: 'failed'; error: string };

/**
 * Creates an agent from a chat history export (ADR 0070 §6) under its exported slug, since the
 * stack's import matches profiles by name. A slug already taken here means the agent exists, so
 * nothing is created. Unlike a new agent, the profile must exist before the import runs, so a
 * gateway error fails the create. Hermes's `profiles.create` makes `profiles/<slug>/` and writes
 * `soul` before it replies (`tui_gateway/methods_profiles.py`, `hermes_cli/profiles.py`), so
 * `sessions.sh import` counts it as a profile. A folder there that isn't a profile by Hermes's rule
 * (readHermesProfileFolder) makes Hermes refuse the create, and it may hold the person's files, so
 * the create fails and names it. A deleted profile's folder is left to Hermes, which replaces it
 * or refuses with its own message. Model and toolsets start at this install's defaults, as for any
 * new agent.
 */
export function createHermesAgentFromExport(exported: AgentProfile, soul: string | null): Promise<ExportedAgentCreate> {
  return createQueue(async () => {
    const slug = exported.slug;
    if (RESERVED_SLUGS.has(slug) || exported.builtIn) return { kind: 'failed', error: `“${slug}” is reserved here.` };
    if ((await mergeAgents()).some((a) => a.slug === slug)) return { kind: 'exists' };
    const folder = await readHermesProfileFolder(getStackFiles(), slug);
    if (folder === 'profile') return { kind: 'exists' };
    if (folder === 'not-a-profile') {
      return {
        kind: 'failed',
        error: `A folder named “${slug}” is in the agents’ profiles folder but isn’t an agent. Move or remove ${profileDirRel(slug)} in the stack’s data folder, then import again.`,
      };
    }
    const agent: AgentProfile = {
      slug,
      displayName: exported.displayName,
      handle: exported.handle,
      role: exported.role,
      builtIn: false,
      createdAt: exported.createdAt,
    };
    try {
      const gateway = getHermesGatewaySession();
      await gateway.ensureConnected();
      await gateway.createProfile({
        name: slug,
        description: agent.role,
        soul: soul?.trim() ? soul : soulForRole(agent.displayName, agent.role),
        mirrorCredentials: true,
      });
    } catch (err) {
      const message = errorText(err);
      if (!/already|exists/i.test(message)) return { kind: 'failed', error: message };
    }
    await registerNewAgent(agent);
    // The import needs this exact slug, so a deleted agent's is taken back.
    forgetDeletedAgent(slug);
    return { kind: 'created', agent };
  });
}

/**
 * Edit a personality's name, handle and role (ADR 0010 §4). The slug is its Hermes profile, so
 * it stays. A new role (or name) goes into the profile's description and SOUL.md, unless the
 * soul was edited by hand. The built-in agent's name comes from the stack, so it isn't
 * editable here.
 */
export async function updateHermesAgent(
  payload: HermesAgentUpdatePayload
): Promise<HermesAgentUpdateResult> {
  const agent = getStoredAgent(payload.slug?.trim() ?? '');
  if (!agent) {
    return { success: false, error: 'Unknown agent.' };
  }
  if (agent.builtIn || agent.slug === BUILTIN_ASSISTANT_SLUG) {
    return { success: false, error: 'The built-in agent can’t be edited.' };
  }
  const fields = agentFields(payload);
  if ('error' in fields) return { success: false, error: fields.error };
  const { displayName, role, handle } = fields;

  const next: AgentProfile = { ...agent, displayName, handle, role };
  const renamed = displayName !== agent.displayName;
  const roleChanged = role !== agent.role.trim();
  if (!renamed && !roleChanged && handle === agent.handle) {
    return { success: true, agent };
  }

  let soulKept = false;
  let error: string | undefined;
  if (renamed || roleChanged) {
    try {
      const gateway = getHermesGatewaySession();
      const current =
        (await readSoulFile(getStackFiles(), agent.slug)) ??
        (await gateway.describeProfile(agent.slug)).soul ??
        null;
      const soul = current ? rewriteSoulIdentity(current, agent, next) : null;
      soulKept = soul === null;
      const sections = {
        ...(roleChanged ? { description: role } : {}),
        ...(soul !== null ? { soul } : {}),
      };
      if (Object.keys(sections).length > 0) {
        const { ok } = await gateway.configureProfile(agent.slug, sections);
        if (!ok) error = 'Saved, but Hermes didn’t take all of the change. Try again.';
      }
    } catch (err) {
      const message = errorText(err);
      error = `Saved, but Hermes didn’t take the change: ${message}`;
    }
  }

  // Deleted while Hermes was taking the change: writing the record would bring the agent back.
  if (agentHeld(agent.slug) || !getStoredAgent(agent.slug)) {
    return { success: false, error: 'This agent is being deleted.' };
  }
  upsertStoredAgent(next);
  await upsertRegistry(next);

  // Every scope's thread (quiet start decision 9).
  const threads = renamed
    ? listAgentThreads(getAgentThreadMaps()).filter((t) => t.agentSlug === agent.slug)
    : [];
  for (const { id } of threads) {
    try {
      await getHermesGatewaySession().setSessionTitle(id, `DM · ${displayName}`);
    } catch {
      // The rail names DMs after the agent; only Hermes's own list keeps the old title.
    }
  }

  return {
    success: true,
    agent: next,
    ...(soulKept ? { soulKept } : {}),
    ...(error ? { error } : {}),
  };
}

export function resolveProfileForAgent(agentSlug: string | null | undefined): string | null {
  if (!agentSlug || agentSlug === BUILTIN_ASSISTANT_SLUG) return null;
  return agentSlug;
}

export async function getHermesAgentSoul(
  payload: HermesAgentSoulPayload
): Promise<HermesAgentSoulResult> {
  const slug = payload.slug.trim();
  const agent = getStoredAgent(slug);
  if (!agent) {
    return { success: false, error: 'Unknown agent.' };
  }

  const fileSoul = await readSoulFile(getStackFiles(), slug);
  let described: string | null;
  try {
    const snapshot = await getHermesGatewaySession().describeProfile(
      agent.builtIn ? '' : slug
    );
    described = snapshot.soul?.trim() ? snapshot.soul : null;
  } catch {
    described = null;
  }

  if (agent.builtIn && !described && !fileSoul) {
    return { success: true, excerpt: null, canOpen: false };
  }

  const raw = described ?? fileSoul;
  const excerpt = raw ? excerptSoul(raw) || null : null;
  return {
    success: true,
    excerpt,
    // Opening it in Finder needs the file on this machine.
    canOpen: Boolean(fileSoul) && hasStackCapability('hostFolders'),
  };
}

/**
 * The SOUL.md of an agent Boundary created, from its profile folder, or null for the built-in
 * agent (its soul is the default profile's system prompt) and for a missing or empty file.
 */
export async function readAgentSoul(slug: string): Promise<string | null> {
  const agent = getStoredAgent(slug);
  if (!agent || agent.builtIn) return null;
  const soul = (await readSoulFile(getStackFiles(), slug))?.trim();
  return soul || null;
}

/** sha256 hex of a soul's UTF-8 text. A missing file is '' rather than a hash. */
export function soulHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** The built-in agent, or one Boundary created. */
function isKnownAgent(slug: string): boolean {
  return slug === BUILTIN_ASSISTANT_SLUG || Boolean(getStoredAgent(slug));
}

/** The whole SOUL.md of any agent, through the stack's files, so a remote stack works too. */
export async function readAgentSoulText(payload: HermesAgentSoulPayload): Promise<HermesAgentSoulTextResult> {
  const slug = payload.slug?.trim() ?? '';
  if (!isKnownAgent(slug)) return { success: false, error: 'Unknown agent.' };
  try {
    const text = await getStackFiles().readText('data', soulFileRel(slug));
    if (text === null) return { success: true, text: '', hash: '', missing: true, legacyRules: false };
    return { success: true, text, hash: soulHash(text), missing: false, legacyRules: hasLegacyAppSections(text) };
  } catch (err) {
    return { success: false, error: errorText(err) };
  }
}

/**
 * Save a whole soul (ADR 0075 §4). Refuses empty text, since Hermes would fall back to its stock
 * identity. When the file changed since it was read (`baseHash`), nothing is written unless
 * `force` is set. Hermes reads SOUL.md when it builds a session's prompt, so new chats get it.
 */
export async function saveAgentSoul(payload: HermesAgentSaveSoulPayload): Promise<HermesAgentSaveSoulResult> {
  const slug = payload.slug?.trim() ?? '';
  if (!isKnownAgent(slug)) return { success: false, error: 'Unknown agent.' };
  const text = payload.text ?? '';
  if (!text.trim()) return { success: false, error: 'A soul can’t be empty.' };
  try {
    const files = getStackFiles();
    const rel = soulFileRel(slug);
    if (!payload.force) {
      const current = await files.readText('data', rel);
      const currentHash = current === null ? '' : soulHash(current);
      if (currentHash !== payload.baseHash) return { success: true, conflict: true };
    }
    await files.writeText('data', rel, text);
    console.log(`[hermesAgents] soul saved ${slug}`);
    persistDebugLog('agent-soul', 'soul saved', { slug });
    return { success: true, hash: soulHash(text) };
  } catch (err) {
    return { success: false, error: errorText(err) };
  }
}

export function revealHermesAgentSoul(
  payload: HermesAgentSoulPayload
): IpcResult {
  const hostFoldersRefusal = stackCapabilityRefusal('hostFolders');
  if (hostFoldersRefusal) return { success: false, error: hostFoldersRefusal };
  const slug = payload.slug.trim();
  const filePath = resolveSoulFilePath(resolveActiveAssistantDataRoot(), slug);
  if (!fs.existsSync(filePath)) {
    return { success: false, error: 'SOUL.md is not on this machine.' };
  }
  shell.showItemInFolder(filePath);
  return { success: true };
}
