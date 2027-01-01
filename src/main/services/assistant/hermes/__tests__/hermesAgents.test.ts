import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  agentSlugFromDisplayName,
  BUILTIN_ASSISTANT_SLUG,
} from '../../../../../shared/types/hermesAgentTypes';

const getSessionAgentSlug = vi.fn();
const setSessionAgentSlug = vi.fn();
const getStandingDmMap = vi.fn();
const setStandingDmSessionId = vi.fn();
/** Each agent's project threads, by slug and project id (quiet start decision 9). */
const projectThreads = vi.hoisted(() => ({ map: {} as Record<string, Record<string, string | null>> }));
const getStoredAgent = vi.fn();
const getChannelBySessionId = vi.fn();
const storedIds = new Map<string, string>();
const upsertStoredAgent = vi.fn();
const noteAgentMade = vi.fn();
const listDeletedAgents = vi.fn((): Array<{ slug: string; displayName: string; deletedAt: string }> => []);
const forgetDeletedAgent = vi.fn();
const describeProfile = vi.fn();
const configureProfile = vi.fn();
const setSessionTitle = vi.fn();
const dataRoot = vi.hoisted(() => ({ dir: '' }));
const persistDebugLog = vi.hoisted(() => vi.fn());
vi.mock('../../../../persistDebugLog', () => ({ persistDebugLog }));

vi.mock('../hermesAgentStore', () => ({
  getSessionAgentSlug: (...args: unknown[]) => getSessionAgentSlug(...args),
  setSessionAgentSlug: (...args: unknown[]) => setSessionAgentSlug(...args),
  getSessionChannelId: vi.fn().mockReturnValue(null),
  setSessionChannelId: vi.fn(),
  getStandingDmMap: (...args: unknown[]) => getStandingDmMap(...args),
  setStandingDmSessionId: (...args: unknown[]) => setStandingDmSessionId(...args),
  getAgentThreadMaps: () => ({
    standingDmByAgent: (getStandingDmMap() as Record<string, string | null> | undefined) ?? {},
    projectThreadsByAgent: projectThreads.map,
  }),
  getChannelBySessionId: (...args: unknown[]) => getChannelBySessionId(...args),
  getStoredChannel: vi.fn().mockReturnValue(null),
  listStoredChannels: vi.fn().mockReturnValue([]),
  noteAgentMade: (...args: unknown[]) => noteAgentMade(...args),
  listDeletedAgents: () => listDeletedAgents(),
  forgetDeletedAgent: (...args: unknown[]) => forgetDeletedAgent(...args),
  getProjectAgentMembership: () => ({ since: '2026-12-01T00:00:00.000Z', byProject: {}, newAgents: [] as string[] }),
  listStoredAgents: vi.fn().mockReturnValue([
    {
      slug: 'assistant',
      displayName: 'Hermes',
      handle: 'Hermes',
      role: 'Default',
      builtIn: true,
      createdAt: '1970-01-01T00:00:00.000Z',
    },
  ]),
  upsertStoredAgent: (...args: unknown[]) => upsertStoredAgent(...args),
  getStoredAgent: (...args: unknown[]) => getStoredAgent(...args),
  getOrchestratorRecord: vi.fn().mockReturnValue(null),
}));

const setUpNewHermesProfile = vi.fn().mockResolvedValue(undefined);
vi.mock('../../AssistantStackService', () => ({
  setUpNewHermesProfile: (...args: unknown[]) => setUpNewHermesProfile(...args),
}));

vi.mock('../../resolveAssistantRoot', () => ({
  resolveActiveAssistantDataRoot: () => dataRoot.dir,
}));

vi.mock('../../../stackHost/activeStack', async () => {
  const { localStackFiles } = await import('../../../stackHost/localStackHost');
  return {
    getStackFiles: () =>
      localStackFiles({ stackRoot: path.dirname(dataRoot.dir), userContentRoot: () => dataRoot.dir }),
  };
});

vi.mock('../../assistantPaths', () => ({
  resolveAssistantDataRoot: () => '/tmp/boundary-test-assistant-data',
}));

const createProfile = vi.fn();
vi.mock('../hermesGatewaySession', () => ({
  getHermesGatewaySession: () => ({
    ensureConnected: vi.fn(),
    createProfile: (...args: unknown[]) => createProfile(...args),
    createSessionWithSeed: vi.fn(),
    storedSessionId: (id: string) => storedIds.get(id) ?? id,
    describeProfile: (...args: unknown[]) => describeProfile(...args),
    configureProfile: (...args: unknown[]) => configureProfile(...args),
    setSessionTitle: (...args: unknown[]) => setSessionTitle(...args),
  }),
}));

describe('agentSlugFromDisplayName', () => {
  it('slugifies display names', () => {
    expect(agentSlugFromDisplayName('UI/UX Designer')).toBe('ui-ux-designer');
    expect(agentSlugFromDisplayName('  Staff Recruiter  ')).toBe('staff-recruiter');
  });
});

describe('annotateThreadsWithAgents (ADR 0023)', () => {
  let standing: Record<string, string | null>;
  let meta: Map<string, string>;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    storedIds.clear();
    standing = {};
    getStandingDmMap.mockImplementation(() => ({ ...standing }));
    setStandingDmSessionId.mockImplementation((slug: string, id: string | null) => {
      standing[slug] = id;
    });
    meta = new Map<string, string>();
    getSessionAgentSlug.mockImplementation((id: string) => meta.get(id) ?? null);
    setSessionAgentSlug.mockImplementation((id: string, slug: string) => {
      meta.set(id, slug);
    });
    getChannelBySessionId.mockReturnValue(null);
  });

  const at = (secondsAgo: number) => new Date(Date.now() - secondsAgo * 1000).toISOString();

  it('classifies channel, built-in, standing, non-standing, external and unknown owners', async () => {
    standing = { ana: 'ana-dm' };
    meta.set('hermes-1', BUILTIN_ASSISTANT_SLUG);
    meta.set('ana-dm', 'ana');
    meta.set('ana-old', 'ana');
    meta.set('gone-1', 'deleted-agent');
    getChannelBySessionId.mockImplementation((id: string) =>
      id === 'room' ? { id: 'ch1', slug: 'research', sessionId: 'room', memberSlugs: [] } : null
    );
    const { annotateThreadsWithAgents } = await import('../hermesAgents');
    const threads = annotateThreadsWithAgents([
      { id: 'room', title: 'room', updatedAt: at(1) },
      { id: 'hermes-1', title: 'Plan', updatedAt: at(2) },
      { id: 'ana-dm', title: 'DM · Ana', updatedAt: at(3) },
      { id: 'ana-old', title: 'Older Ana chat', updatedAt: at(4) },
      { id: 'tg-1', title: 'Groceries', source: 'telegram', updatedAt: at(5) },
      { id: 'gone-1', title: 'Orphan', updatedAt: at(6) },
    ]);
    const byId = Object.fromEntries(threads.map((t) => [t.id, t]));

    expect(byId.room).toMatchObject({ kind: 'channel', channelSlug: 'research' });
    expect(byId['hermes-1']).toMatchObject({ kind: 'hermes', agentSlug: BUILTIN_ASSISTANT_SLUG });
    expect(byId['ana-dm']).toMatchObject({ kind: 'dm', agentSlug: 'ana' });
    expect(byId['ana-old']).toMatchObject({ kind: 'side', agentSlug: 'ana' });
    expect(byId['tg-1']).toMatchObject({
      kind: 'hermes',
      agentSlug: BUILTIN_ASSISTANT_SLUG,
      source: 'telegram',
    });
    // The transcript lives in that profile, so it stays the agent's side chat.
    expect(byId['gone-1']).toMatchObject({ kind: 'side', agentSlug: 'deleted-agent' });
    expect(threads).toHaveLength(6);
  });

  it('marks each agent thread with its scope, and lists one whose project is gone as a side chat', async () => {
    standing = { ana: 'ana-home' };
    projectThreads.map = { ana: { site: 'ana-site', gone: 'ana-gone' } };
    for (const id of ['ana-home', 'ana-site', 'ana-gone', 'ana-side']) meta.set(id, 'ana');
    const projects = await import('../hermesProjectStore');
    projects.resetHermesProjectsStoreForTests();
    projects.upsertStoredHermesProject({
      id: 'site',
      name: 'site',
      hostPath: '/Users/u/Sites/site',
      containerPath: '/opt/projects/site',
      slug: 'site',
      kind: 'host-folder',
      createdAt: 'c',
      updatedAt: 'c',
    });
    const { annotateThreadsWithAgents } = await import('../hermesAgents');
    try {
      const byId = Object.fromEntries(
        annotateThreadsWithAgents([
          { id: 'ana-home', title: 'DM · Ana', updatedAt: at(1) },
          { id: 'ana-site', title: 'DM · Ana', updatedAt: at(2) },
          { id: 'ana-gone', title: 'DM · Ana', updatedAt: at(3) },
          { id: 'ana-side', title: 'Side', updatedAt: at(4) },
        ]).map((t) => [t.id, t])
      );
      expect(byId['ana-home']).toMatchObject({ kind: 'dm', agentScope: null });
      expect(byId['ana-site']).toMatchObject({ kind: 'dm', agentScope: 'site' });
      expect(byId['ana-gone']).toMatchObject({ kind: 'side', agentSlug: 'ana' });
      expect(byId['ana-gone']).not.toHaveProperty('agentScope');
      expect(byId['ana-side']).toMatchObject({ kind: 'side' });
    } finally {
      projectThreads.map = {};
      projects.resetHermesProjectsStoreForTests();
    }
  });

  it('turns every pre-0023 Assistant session into a Hermes chat and never pins one', async () => {
    // Before 0023 the newest Assistant session was its standing DM; the store drops that key.
    const { annotateThreadsWithAgents } = await import('../hermesAgents');
    const threads = annotateThreadsWithAgents([
      { id: 'was-standing', title: 'Newest', updatedAt: at(1) },
      { id: 'was-leftover', title: 'Older', updatedAt: at(9) },
    ]);
    expect(threads.map((t) => t.kind)).toEqual(['hermes', 'hermes']);
    expect(setStandingDmSessionId).not.toHaveBeenCalled();
  });

  it('is idempotent across repeated lists', async () => {
    standing = { ana: 'ana-dm' };
    meta.set('ana-dm', 'ana');
    const { annotateThreadsWithAgents } = await import('../hermesAgents');
    const input = [
      { id: 'ana-dm', title: 'DM', updatedAt: at(1) },
      { id: 'x', title: 'Hermes', updatedAt: at(2) },
    ];
    const first = annotateThreadsWithAgents(input);
    const second = annotateThreadsWithAgents(input);
    expect(second).toEqual(first);
  });

  it('matches a standing DM saved under its runtime id', async () => {
    standing = { ana: 'runtime-7' };
    storedIds.set('runtime-7', 'stored-7');
    meta.set('stored-7', 'ana');
    const { annotateThreadsWithAgents } = await import('../hermesAgents');
    const [thread] = annotateThreadsWithAgents([{ id: 'stored-7', title: 'DM', updatedAt: at(1) }]);
    expect(thread.kind).toBe('dm');
  });
});

describe('createHermesAgent', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it.each([
    [{ displayName: 'Hermes', role: 'Researcher' }],
    [{ displayName: 'hermes ', role: 'Researcher' }],
    [{ displayName: 'Ana', handle: '@Hermes', role: 'Researcher' }],
  ])('refuses the built-in agent name (%o)', async (payload) => {
    const { createHermesAgent } = await import('../hermesAgents');
    const result = await createHermesAgent(payload);
    expect(result.success).toBe(false);
    expect(result.error).toContain('Hermes');
  });

  it('gives two agents created at once different slugs', async () => {
    dataRoot.dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-agents-')), 'data');
    const { createHermesAgent } = await import('../hermesAgents');
    const [first, second] = await Promise.all([
      createHermesAgent({ displayName: 'Researcher', role: 'Finds sources.' }),
      createHermesAgent({ displayName: 'Researcher', role: 'Finds more sources.' }),
    ]);
    expect(first.success && second.success).toBe(true);
    expect(first.agent?.slug).not.toBe(second.agent?.slug);
  });

  it('doesn’t give a deleted agent’s slug to a new one, which keeps its name', async () => {
    dataRoot.dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-agents-')), 'data');
    listDeletedAgents.mockReturnValueOnce([{ slug: 'ana', displayName: 'Ana', deletedAt: 'd' }]);
    const { createHermesAgent } = await import('../hermesAgents');
    const result = await createHermesAgent({ displayName: 'Ana', role: 'Finds sources.' });
    expect(result.agent).toMatchObject({ slug: 'ana-2', displayName: 'Ana' });
  });

  it('keeps every row when a create and an update write the registry at once', async () => {
    dataRoot.dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-agents-')), 'data');
    const { createHermesAgent, updateHermesAgent } = await import('../hermesAgents');
    const first = await createHermesAgent({ displayName: 'Researcher', role: 'Finds sources.' });
    getStoredAgent.mockImplementation((slug: string) =>
      slug === first.agent!.slug ? first.agent : null
    );
    const [, updated] = await Promise.all([
      createHermesAgent({ displayName: 'Scout', role: 'Looks ahead.' }),
      updateHermesAgent({ slug: first.agent!.slug, displayName: 'Reader', role: 'Reads sources.' }),
    ]);
    getStoredAgent.mockReset();
    expect(updated.success).toBe(true);
    const registry = path.join(dataRoot.dir, 'hermes', 'agents', 'registry.json');
    const rows = (JSON.parse(fs.readFileSync(registry, 'utf8')) as {
      agents: Array<{ name: string; display_name: string }>;
    }).agents;
    expect(rows.map((r) => [r.name, r.display_name])).toEqual([
      [first.agent!.slug, 'Reader'],
      ['scout', 'Scout'],
    ]);
  });

  it('lists agents from the registry file alongside stored ones', async () => {
    dataRoot.dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-agents-')), 'data');
    const registry = path.join(dataRoot.dir, 'hermes', 'agents', 'registry.json');
    fs.mkdirSync(path.dirname(registry), { recursive: true });
    fs.writeFileSync(registry, JSON.stringify({ agents: [{ name: 'scout', display_name: 'Scout', role: 'Looks ahead.' }] }));
    const { listHermesAgents } = await import('../hermesAgents');
    const result = await listHermesAgents();
    expect(result.success).toBe(true);
    expect(result.agents.map((agent) => agent.slug)).toEqual(['assistant', 'scout']);
    // Found in the registry: new to project membership only once membership has begun.
    expect(noteAgentMade).toHaveBeenCalledWith('scout', { ifStarted: true });
  });

  it('lists only stored agents when the registry file is missing or unreadable', async () => {
    dataRoot.dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-agents-')), 'data');
    const { listHermesAgents } = await import('../hermesAgents');
    expect((await listHermesAgents()).agents.map((agent) => agent.slug)).toEqual(['assistant']);
    const registry = path.join(dataRoot.dir, 'hermes', 'agents', 'registry.json');
    fs.mkdirSync(path.dirname(registry), { recursive: true });
    fs.writeFileSync(registry, '{ not json');
    expect((await listHermesAgents()).agents.map((agent) => agent.slug)).toEqual(['assistant']);
  });

  it('sets up the new profile with what the stack bootstrap never wrote', async () => {
    dataRoot.dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-agents-')), 'data');
    setUpNewHermesProfile.mockClear();
    const { createHermesAgent } = await import('../hermesAgents');
    const result = await createHermesAgent({ displayName: 'Researcher', role: 'Finds sources.' });
    expect(result.success).toBe(true);
    // Made at Home: in no project until added to one (quiet start decision 8).
    expect(noteAgentMade).toHaveBeenCalledWith(result.agent?.slug);
    await vi.waitFor(() =>
      expect(setUpNewHermesProfile).toHaveBeenCalledWith(result.agent?.slug)
    );
  });

  it('logs a profile Hermes did not create by its error name, and still registers the agent', async () => {
    persistDebugLog.mockClear();
    createProfile.mockRejectedValueOnce(new Error('bad description: Finds sources.'));
    setUpNewHermesProfile.mockRejectedValueOnce(new Error('disk full'));
    const { createHermesAgent } = await import('../hermesAgents');
    const result = await createHermesAgent({ displayName: 'Unlucky', role: 'Finds sources.' });
    expect(result.success).toBe(true);
    const slug = result.agent?.slug;
    await vi.waitFor(() =>
      expect(persistDebugLog.mock.calls).toEqual([
        ['agents', 'profile create failed', { slug, errorName: 'Error' }],
        ['agents', 'new profile setup failed', { slug, errorName: 'Error' }],
      ])
    );
  });

  it('creates with the supplied soul as given (ADR 0075 §5)', async () => {
    createProfile.mockClear();
    dataRoot.dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-agents-')), 'data');
    const { createHermesAgent } = await import('../hermesAgents');
    const soul = '# Scout\r\n\n  Mine, with ```code``` and trailing space.  \n\n';
    await createHermesAgent({ displayName: 'Scout', role: 'Finds things.', soul });
    expect((createProfile.mock.calls[0]?.[0] as { soul: string }).soul).toBe(soul);
  });

  it('falls back to the name and role for a blank soul', async () => {
    createProfile.mockClear();
    dataRoot.dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-agents-')), 'data');
    const { createHermesAgent } = await import('../hermesAgents');
    await createHermesAgent({ displayName: 'Scout', role: 'Finds things.', soul: '  \n' });
    expect((createProfile.mock.calls[0]?.[0] as { soul: string }).soul).toBe('# Scout\n\nFinds things.\n');
  });

  it('writes a soul of the name and role only; the app rules come from the skill (ADR 0075 §3)', async () => {
    createProfile.mockClear();
    const { createHermesAgent } = await import('../hermesAgents');
    await createHermesAgent({ displayName: 'Scheduler', role: 'Keeps the week in order.' });
    const soul = (createProfile.mock.calls[0]?.[0] as { soul: string }).soul;
    expect(soul).toBe('# Scheduler\n\nKeeps the week in order.\n');
  });
});

describe('createHermesAgentFromExport (ADR 0070 §6)', () => {
  const exported = {
    slug: 'writer-2',
    displayName: 'Writer',
    handle: 'Writer',
    role: 'Drafts posts.',
    builtIn: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    chatRepliesVoiceId: 'v-1',
  };

  beforeEach(() => {
    vi.resetModules();
    createProfile.mockReset().mockResolvedValue(undefined);
    upsertStoredAgent.mockClear();
    dataRoot.dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-agents-')), 'data');
  });

  it('creates the profile under the exported slug with the exported SOUL.md', async () => {
    const { createHermesAgentFromExport } = await import('../hermesAgents');
    const result = await createHermesAgentFromExport(exported, '# Writer\nExported soul.\n');
    expect(result.kind).toBe('created');
    expect(createProfile).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'writer-2', description: 'Drafts posts.', soul: '# Writer\nExported soul.\n' })
    );
    // Its writing voices are set by the reapply, once the voices are matched here.
    expect(upsertStoredAgent).toHaveBeenCalledWith({
      slug: 'writer-2',
      displayName: 'Writer',
      handle: 'Writer',
      role: 'Drafts posts.',
      builtIn: false,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
  });

  it('may take a deleted agent’s slug back, and drops its deleted record', async () => {
    forgetDeletedAgent.mockClear();
    listDeletedAgents.mockReturnValue([{ slug: 'writer-2', displayName: 'Writer', deletedAt: 'd' }]);
    const { createHermesAgentFromExport } = await import('../hermesAgents');
    const result = await createHermesAgentFromExport(exported, null);
    listDeletedAgents.mockReturnValue([]);
    expect(result).toMatchObject({ kind: 'created', agent: { slug: 'writer-2' } });
    expect(forgetDeletedAgent).toHaveBeenCalledWith('writer-2');
  });

  it('creates nothing when the profile folder or an agent already has the slug', async () => {
    fs.mkdirSync(path.join(dataRoot.dir, 'hermes', 'profiles', 'writer-2'), { recursive: true });
    fs.writeFileSync(path.join(dataRoot.dir, 'hermes', 'profiles', 'writer-2', 'SOUL.md'), '# Writer\n');
    const { createHermesAgentFromExport } = await import('../hermesAgents');
    expect(await createHermesAgentFromExport(exported, null)).toEqual({ kind: 'exists' });
    expect(await createHermesAgentFromExport({ ...exported, slug: 'assistant' }, null)).toMatchObject({ kind: 'failed' });
    expect(createProfile).not.toHaveBeenCalled();
    expect(upsertStoredAgent).not.toHaveBeenCalled();
  });

  it('fails and names a folder under the slug that isn’t a profile, which Hermes would refuse', async () => {
    fs.mkdirSync(path.join(dataRoot.dir, 'hermes', 'profiles', 'writer-2', 'memories'), { recursive: true });
    const { createHermesAgentFromExport } = await import('../hermesAgents');
    const result = await createHermesAgentFromExport(exported, null);
    expect(result).toMatchObject({ kind: 'failed', error: expect.stringContaining('hermes/profiles/writer-2') });
    expect(createProfile).not.toHaveBeenCalled();
    expect(upsertStoredAgent).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(dataRoot.dir, 'hermes', 'profiles', 'writer-2', 'memories'))).toBe(true);
  });

  it('leaves a deleted profile’s folder to Hermes, which replaces it', async () => {
    const profiles = path.join(dataRoot.dir, 'hermes', 'profiles');
    fs.mkdirSync(path.join(profiles, 'writer-2'), { recursive: true });
    fs.mkdirSync(path.join(profiles, '.deleted'), { recursive: true });
    fs.writeFileSync(path.join(profiles, '.deleted', 'writer-2'), 'deleted\n');
    const { createHermesAgentFromExport } = await import('../hermesAgents');
    expect((await createHermesAgentFromExport(exported, null)).kind).toBe('created');
    expect(createProfile).toHaveBeenCalledOnce();
  });

  it('fails when the gateway can’t make the profile, so the import reports the agent as not created', async () => {
    createProfile.mockRejectedValue(new Error('gateway down'));
    const { createHermesAgentFromExport } = await import('../hermesAgents');
    expect(await createHermesAgentFromExport(exported, null)).toEqual({ kind: 'failed', error: 'gateway down' });
    expect(upsertStoredAgent).not.toHaveBeenCalled();
  });
});

describe('updateHermesAgent (ADR 0010 §4)', () => {
  const ana = {
    slug: 'ana',
    displayName: 'Ana',
    handle: 'ana',
    role: 'Find vendors.',
    builtIn: false,
    createdAt: '2026-09-22T00:00:00.000Z',
  };
  const soulPath = () => path.join(dataRoot.dir, 'hermes', 'profiles', 'ana', 'SOUL.md');
  const writeSoul = (text: string) => {
    fs.mkdirSync(path.dirname(soulPath()), { recursive: true });
    fs.writeFileSync(soulPath(), text);
  };

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    dataRoot.dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-agent-edit-')), 'data');
    getStoredAgent.mockImplementation((slug: string) => (slug === 'ana' ? ana : null));
    getStandingDmMap.mockReturnValue({ ana: 'dm-ana' });
    configureProfile.mockResolvedValue({ ok: true });
    setSessionTitle.mockResolvedValue(undefined);
    describeProfile.mockResolvedValue({ soul: null });
  });

  afterEach(() => {
    fs.rmSync(path.dirname(dataRoot.dir), { recursive: true, force: true });
  });

  it('saves the new name, handle and role, and writes them into the profile', async () => {
    writeSoul('# Ana\n\nFind vendors.\n\n## Memory\n');
    const { updateHermesAgent } = await import('../hermesAgents');
    const result = await updateHermesAgent({
      slug: 'ana',
      displayName: 'Ana Pricing',
      handle: '@ana-p',
      role: 'Compare pricing.',
    });
    expect(result).toEqual({
      success: true,
      agent: { ...ana, displayName: 'Ana Pricing', handle: 'ana-p', role: 'Compare pricing.' },
    });
    expect(configureProfile).toHaveBeenCalledWith('ana', {
      description: 'Compare pricing.',
      soul: '# Ana Pricing\n\nCompare pricing.\n\n## Memory\n',
    });
    expect(upsertStoredAgent).toHaveBeenCalledWith(result.agent);
    expect(setSessionTitle).toHaveBeenCalledWith('dm-ana', 'DM · Ana Pricing');
  });

  it('keeps a hand-edited soul and says so', async () => {
    writeSoul('# Ana, vendor hunter\n\nMy own instructions.\n');
    const { updateHermesAgent } = await import('../hermesAgents');
    const result = await updateHermesAgent({ slug: 'ana', displayName: 'Ana', role: 'Compare.' });
    expect(result).toMatchObject({ success: true, soulKept: true });
    expect(configureProfile).toHaveBeenCalledWith('ana', { description: 'Compare.' });
    expect(setSessionTitle).not.toHaveBeenCalled();
  });

  it('changes only Boundary’s record for a new handle', async () => {
    const { updateHermesAgent } = await import('../hermesAgents');
    const result = await updateHermesAgent({
      slug: 'ana',
      displayName: 'Ana',
      handle: 'vendors',
      role: 'Find vendors.',
    });
    expect(result.agent?.handle).toBe('vendors');
    expect(configureProfile).not.toHaveBeenCalled();
  });

  it('saves even when Hermes refuses, and reports it', async () => {
    configureProfile.mockRejectedValue(new Error('gateway down'));
    const { updateHermesAgent } = await import('../hermesAgents');
    const result = await updateHermesAgent({ slug: 'ana', displayName: 'Ana', role: 'Compare.' });
    expect(result.success).toBe(true);
    expect(result.error).toContain('gateway down');
    expect(upsertStoredAgent).toHaveBeenCalled();
  });

  it('refuses the built-in agent, its name, and an empty role', async () => {
    getStoredAgent.mockImplementation((slug: string) =>
      slug === 'assistant'
        ? { ...ana, slug: 'assistant', displayName: 'Hermes', builtIn: true }
        : slug === 'ana'
          ? ana
          : null
    );
    const { updateHermesAgent } = await import('../hermesAgents');
    const builtIn = await updateHermesAgent({ slug: 'assistant', displayName: 'H', role: 'x' });
    expect(builtIn.success).toBe(false);
    const named = await updateHermesAgent({ slug: 'ana', displayName: 'Hermes', role: 'x' });
    expect(named.error).toContain('Hermes');
    expect((await updateHermesAgent({ slug: 'ana', displayName: 'Ana', role: ' ' })).success).toBe(
      false
    );
    expect(upsertStoredAgent).not.toHaveBeenCalled();
  });
});

describe('reading and saving a whole soul (ADR 0075 §4)', () => {
  const scout = {
    slug: 'scout',
    displayName: 'Scout',
    handle: 'scout',
    role: 'Finds things.',
    builtIn: false,
    createdAt: '2026-12-04T00:00:00.000Z',
  };
  const builtinSoul = () => path.join(dataRoot.dir, 'hermes', 'SOUL.md');
  const scoutSoul = () => path.join(dataRoot.dir, 'hermes', 'profiles', 'scout', 'SOUL.md');
  const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    dataRoot.dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-soul-')), 'data');
    getStoredAgent.mockImplementation((slug: string) => (slug === 'scout' ? scout : null));
  });

  afterEach(() => {
    fs.rmSync(path.dirname(dataRoot.dir), { recursive: true, force: true });
  });

  it('readAgentSoulText reports missing for the built-in', async () => {
    const { readAgentSoulText } = await import('../hermesAgents');
    expect(await readAgentSoulText({ slug: BUILTIN_ASSISTANT_SLUG })).toEqual({
      success: true,
      text: '',
      hash: '',
      missing: true,
      legacyRules: false,
    });
  });

  it('readAgentSoulText returns the whole file, its hash and the old-rules flag', async () => {
    const text = '# Scout\n\nFinds things.\n\n## Memory\n- x\n\nRoom posts without @ wait.\n';
    write(scoutSoul(), text);
    const { readAgentSoulText, soulHash } = await import('../hermesAgents');
    expect(await readAgentSoulText({ slug: 'scout' })).toEqual({
      success: true,
      text,
      hash: soulHash(text),
      missing: false,
      legacyRules: true,
    });
  });

  it('soulHash is the sha256 of the text', async () => {
    const { soulHash } = await import('../hermesAgents');
    expect(soulHash('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('saveAgentSoul writes the built-in soul at hermes/SOUL.md', async () => {
    const { saveAgentSoul, soulHash } = await import('../hermesAgents');
    const result = await saveAgentSoul({ slug: BUILTIN_ASSISTANT_SLUG, text: '# Marlow\n\nMine.\n', baseHash: '' });
    expect(result).toEqual({ success: true, hash: soulHash('# Marlow\n\nMine.\n') });
    expect(fs.readFileSync(builtinSoul(), 'utf8')).toBe('# Marlow\n\nMine.\n');
  });

  it('saveAgentSoul refuses empty text', async () => {
    const { saveAgentSoul } = await import('../hermesAgents');
    const result = await saveAgentSoul({ slug: 'scout', text: '  \n', baseHash: '' });
    expect(result.success).toBe(false);
    expect(fs.existsSync(scoutSoul())).toBe(false);
  });

  it('saveAgentSoul reports a conflict when the file changed', async () => {
    write(scoutSoul(), '# Scout\n\nChanged elsewhere.\n');
    const { saveAgentSoul } = await import('../hermesAgents');
    expect(await saveAgentSoul({ slug: 'scout', text: 'x', baseHash: 'stale' })).toEqual({
      success: true,
      conflict: true,
    });
    expect(fs.readFileSync(scoutSoul(), 'utf8')).toBe('# Scout\n\nChanged elsewhere.\n');
  });

  it('saveAgentSoul saves over the file it was read from', async () => {
    write(scoutSoul(), '# Scout\n\nOld.\n');
    const { saveAgentSoul, soulHash } = await import('../hermesAgents');
    const result = await saveAgentSoul({ slug: 'scout', text: '# Scout\n\nNew.\n', baseHash: soulHash('# Scout\n\nOld.\n') });
    expect(result).toEqual({ success: true, hash: soulHash('# Scout\n\nNew.\n') });
    expect(fs.readFileSync(scoutSoul(), 'utf8')).toBe('# Scout\n\nNew.\n');
    expect(persistDebugLog).toHaveBeenCalledWith('agent-soul', 'soul saved', { slug: 'scout' });
  });

  it('force overwrites despite a changed file', async () => {
    write(scoutSoul(), '# Scout\n\nChanged elsewhere.\n');
    const { saveAgentSoul, soulHash } = await import('../hermesAgents');
    const result = await saveAgentSoul({ slug: 'scout', text: '# Scout\n\nMine.\n', baseHash: 'stale', force: true });
    expect(result).toEqual({ success: true, hash: soulHash('# Scout\n\nMine.\n') });
    expect(fs.readFileSync(scoutSoul(), 'utf8')).toBe('# Scout\n\nMine.\n');
  });

  it('unknown slug fails', async () => {
    const { readAgentSoulText, saveAgentSoul } = await import('../hermesAgents');
    expect(await readAgentSoulText({ slug: 'nobody' })).toEqual({ success: false, error: 'Unknown agent.' });
    expect(await saveAgentSoul({ slug: 'nobody', text: 'x', baseHash: '' })).toEqual({
      success: false,
      error: 'Unknown agent.',
    });
  });
});

describe('historyBudgetFor (CR 0002 R1)', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    storedIds.clear();
    getStandingDmMap.mockReturnValue({ ana: 'dm-ana' });
    const owners: Record<string, string> = {
      'dm-ana': 'ana',
      'side-ana': 'ana',
      'chat-1': BUILTIN_ASSISTANT_SLUG,
    };
    getSessionAgentSlug.mockImplementation((id: string) => owners[id] ?? null);
  });

  it('gives a DM the budget and nothing else one', async () => {
    const { historyBudgetFor, DM_HISTORY_BUDGET } = await import('../hermesSessionIds');
    expect(historyBudgetFor('dm-ana')).toBe(DM_HISTORY_BUDGET);
    expect(historyBudgetFor('side-ana')).toBeUndefined();
    expect(historyBudgetFor('chat-1')).toBeUndefined();
    expect(historyBudgetFor('unknown')).toBeUndefined();
  });

  it("gives an agent's project thread the budget too (quiet start decision 9)", async () => {
    projectThreads.map = { ana: { site: 'site-ana' } };
    getSessionAgentSlug.mockImplementation((id: string) => (id === 'site-ana' ? 'ana' : null));
    try {
      const { historyBudgetFor, DM_HISTORY_BUDGET } = await import('../hermesSessionIds');
      expect(historyBudgetFor('site-ana')).toBe(DM_HISTORY_BUDGET);
    } finally {
      projectThreads.map = {};
    }
  });

  it('knows a DM by its runtime id too', async () => {
    storedIds.set('runtime-ana', 'dm-ana');
    getSessionAgentSlug.mockImplementation((id: string) => (id === 'runtime-ana' ? 'ana' : null));
    const { historyBudgetFor, DM_HISTORY_BUDGET } = await import('../hermesSessionIds');
    expect(historyBudgetFor('runtime-ana')).toBe(DM_HISTORY_BUDGET);
  });
});
