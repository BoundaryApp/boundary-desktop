import { describe, expect, it, vi } from 'vitest';
import { createFakeStackFiles } from '../../stackHost/fakeStackFiles';
import { planHermesProfileWrites } from '../hermesConfigApply';
import { copyAgentMcpEnv, desiredHermesConfig } from '../hermesSettingsApply';
import { parseHermesEnv } from '../stackEnv';

vi.mock('../../../persistDebugLog', () => ({ persistDebugLog: vi.fn() }));

// Upgrading to a stack with list stores (13f4732): the bootstrap renames the default profile's
// `todos` to `todos-main` (Bearer ${TODOS_MAIN_KEY}) and drops TODOS_KEY there, but never sees
// Boundary's agent profiles. Boundary's sync moves the agents over.
describe('agents after the list-store migration', () => {
  const todosMain = { url: 'http://vikunja:3456/api/v2/mcp', headers: { Authorization: 'Bearer ${TODOS_MAIN_KEY}' } };
  const oldTodos = { url: 'http://vikunja:3456/api/v2/mcp', headers: { Authorization: 'Bearer ${TODOS_KEY}' } };
  const searxng = { url: 'http://searxng-mcp:8000/mcp' };
  const defaultConfig = { mcp_servers: { 'todos-main': todosMain, searxng } };
  const agentConfig = { mcp_servers: { todos: oldTodos, searxng } };

  it('gives the agent todos-main and takes todos away', () => {
    const [desired] = desiredHermesConfig({
      profiles: ['ana'],
      agents: ['ana'],
      limits: null,
      defaultConfig,
      agentConfigs: { ana: agentConfig },
      bridge: null,
    });
    const writes = planHermesProfileWrites(desired, agentConfig);
    expect(writes.entries.filter(([key]) => key.startsWith('mcp_servers.'))).toEqual([['mcp_servers.todos-main', todosMain]]);
    expect(writes.remove).toEqual(['mcp_servers.todos']);
  });

  it('moves the agent’s .env from TODOS_KEY to TODOS_MAIN_KEY', async () => {
    const files = createFakeStackFiles({
      'data:hermes/config.yaml': JSON.stringify(defaultConfig),
      'data:hermes/.env': 'TODOS_MAIN_KEY=new\n',
      'data:hermes/profiles/ana/config.yaml': JSON.stringify(agentConfig),
      'data:hermes/profiles/ana/.env': 'TODOS_KEY=old\nOTHER=x\n',
    });
    expect(await copyAgentMcpEnv(files, ['ana'])).toEqual({ changed: true });
    const env = files.files.get('data:hermes/profiles/ana/.env') ?? '';
    expect(env).toContain('TODOS_MAIN_KEY=new');
    expect(env).not.toContain('TODOS_KEY=');
    expect(env).toContain('OTHER=x');
  });

  it('copies a value as Hermes reads it, and writes it so Hermes reads it back unchanged', async () => {
    const files = createFakeStackFiles({
      'data:hermes/config.yaml': JSON.stringify(defaultConfig),
      'data:hermes/.env': '\uFEFF# set by hermes\nTODOS_MAIN_KEY="k \\"q\\" \\\\ #1" # note\n',
      'data:hermes/profiles/ana/config.yaml': JSON.stringify(agentConfig),
      'data:hermes/profiles/ana/.env': 'OTHER=x\n',
    });
    expect(await copyAgentMcpEnv(files, ['ana'])).toEqual({ changed: true });
    const env = files.files.get('data:hermes/profiles/ana/.env') ?? '';
    expect(parseHermesEnv(env)).toEqual({ OTHER: 'x', TODOS_MAIN_KEY: 'k "q" \\ #1' });
    // A second run finds nothing to change.
    expect(await copyAgentMcpEnv(files, ['ana'])).toEqual({ changed: false });
  });
});

// CR 0055: Hermes stages a skill write until the owner approves it on the card.
describe('the skill write gate', () => {
  const desired = desiredHermesConfig({
    profiles: ['', 'ana', 'browser', 'api-server'],
    agents: ['ana'],
    limits: null,
    defaultConfig: {},
    bridge: null,
  });
  const gate = (profile: string) =>
    desired.find((p) => p.profile === profile)!.set.some(([k, v]) => k === 'skills.write_approval' && v === 'true');

  it('is on for the default profile and agents only', () => {
    expect(gate('')).toBe(true);
    expect(gate('ana')).toBe(true);
    expect(gate('browser')).toBe(false);
    expect(gate('api-server')).toBe(false);
  });

  it('writes nothing when Hermes already stores the boolean', () => {
    const want = desired.find((p) => p.profile === 'ana')!;
    const writes = planHermesProfileWrites(want, { skills: { write_approval: true } });
    expect(writes.set.map(([k]) => k)).not.toContain('skills.write_approval');
  });
});

// CR 0059 R1: calendars connected before Boundary wrote read_tools get it at the next apply.
describe('read_tools on calendar entries a profile already has', () => {
  const mac = { url: 'http://host.docker.internal:47001/calendar', trust: 'untrusted' };
  const work = { url: 'http://caldav-mcp:8080/mcp', trust: 'untrusted' };
  const defaultConfig = { mcp_servers: { 'calendar-mac': mac, 'calendar-work': work } };
  const anaConfig = { mcp_servers: { 'calendar-work': work } };
  const desired = (mcpReadTools: boolean) =>
    desiredHermesConfig({
      profiles: ['', 'ana', 'bo', 'browser'],
      agents: ['ana', 'bo'],
      limits: null,
      defaultConfig,
      agentConfigs: { ana: anaConfig, bo: {} },
      bridge: null,
      mcpReadTools,
    });
  const readToolKeys = (profiles: ReturnType<typeof desired>, profile: string) =>
    (profiles.find((p) => p.profile === profile)!.entries ?? [])
      .map(([key]) => key)
      .filter((key) => key.endsWith('.read_tools'));

  it('adds the list under each calendar entry each profile has, and nowhere else', () => {
    const profiles = desired(true);
    expect(readToolKeys(profiles, '')).toEqual([
      'mcp_servers.calendar-mac.read_tools',
      'mcp_servers.calendar-work.read_tools',
    ]);
    expect(readToolKeys(profiles, 'ana')).toEqual(['mcp_servers.calendar-work.read_tools']);
    expect(readToolKeys(profiles, 'bo')).toEqual([]);
    expect(readToolKeys(profiles, 'browser')).toEqual([]);
  });

  it('writes nothing on a stack without the overlay', () => {
    const profiles = desired(false);
    for (const profile of ['', 'ana', 'bo', 'browser']) expect(readToolKeys(profiles, profile)).toEqual([]);
  });

  it('writes nothing once the profile has the list', () => {
    const want = desired(true).find((p) => p.profile === 'ana')!;
    const [[key, list]] = want.entries!.filter(([k]) => k.endsWith('.read_tools'));
    const stored = { mcp_servers: { 'calendar-work': { ...work, read_tools: list } } };
    expect(planHermesProfileWrites(want, stored).entries.map(([k]) => k)).not.toContain(key);
  });
});
