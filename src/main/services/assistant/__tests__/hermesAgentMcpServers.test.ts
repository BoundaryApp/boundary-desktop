import { describe, expect, it } from 'vitest';
import { loadYaml } from '../../loadYaml';
import {
  AGENT_MCP_SERVERS,
  CODING_TOOLS_KEEPALIVE_S,
  agentEnvValues,
  agentMcpEnvPlan,
  defaultMcpServerEntries,
  isAgentMcpServer,
  listStoreEnvRefs,
  mcpEnvRefs,
  staleAgentMcpEntries,
} from '../hermesAgentMcpServers';

const OPENCODE_YAML = `url: http://opencode-mcp:8000/sse
timeout: 600
connect_timeout: 30
tools:
  include:
  - coding_start_task
  - mcp__opencode__coding_start_task
transport: sse
`;

const TODOS_YAML = `url: http://vikunja:3456/api/v2/mcp
timeout: 60
headers:
  Authorization: Bearer todo-secret-123
`;

describe('defaultMcpServerEntries', () => {
  it("lists the chosen servers the default profile has, whole, and never mail", () => {
    const defaultConfig = {
      mcp_servers: {
        opencode: loadYaml(OPENCODE_YAML),
        todos: loadYaml(TODOS_YAML),
        mail: { url: 'http://mail-mcp:8000/mcp' },
      },
    };
    expect(defaultMcpServerEntries(defaultConfig)).toEqual([
      ['mcp_servers.opencode', { ...(loadYaml(OPENCODE_YAML) as object), keepalive_interval: CODING_TOOLS_KEEPALIVE_S }],
      [
        'mcp_servers.todos',
        { url: 'http://vikunja:3456/api/v2/mcp', timeout: 60, headers: { Authorization: 'Bearer todo-secret-123' } },
      ],
    ]);
    expect(AGENT_MCP_SERVERS).not.toContain('mail');
  });

  it('skips entries without a url and configs without servers', () => {
    expect(defaultMcpServerEntries({ mcp_servers: { opencode: { timeout: 60 }, searxng: 'url: x', todos: ['a'] } })).toEqual([]);
    expect(defaultMcpServerEntries({ mcp_servers: ['a'] })).toEqual([]);
    expect(defaultMcpServerEntries({})).toEqual([]);
    expect(defaultMcpServerEntries(null)).toEqual([]);
    expect(defaultMcpServerEntries(undefined)).toEqual([]);
  });
});

describe('mcpEnvRefs', () => {
  it('finds each ${VAR} and ${env:VAR} in the entries, once', () => {
    // The 0.3.15 bootstrap writes `todos` with the token as a reference (stack docs/todo.md).
    const entries: Array<[string, unknown]> = [
      ['mcp_servers.todos', { url: 'http://vikunja:3456/api/v2/mcp', headers: { Authorization: 'Bearer ${TODOS_KEY}' } }],
      ['mcp_servers.searxng', { url: 'http://searxng-mcp:8000/mcp', headers: { 'X-Key': '${env:SEARX_KEY}', Other: 'Bearer ${TODOS_KEY}' } }],
      ['mcp_servers.opencode', { url: 'http://opencode-mcp:8000/sse', tools: { include: ['a', '${NOT VALID}'] } }],
    ];
    expect(mcpEnvRefs(entries)).toEqual(['TODOS_KEY', 'SEARX_KEY']);
  });

  it('finds none in entries with literal values', () => {
    expect(mcpEnvRefs([['mcp_servers.todos', loadYaml(TODOS_YAML)]])).toEqual([]);
  });
});

describe('agentEnvValues', () => {
  it('takes only the names the default profile sets, and never an empty value', () => {
    expect(agentEnvValues({ TODOS_KEY: 'rw', OTHER: 'x', EMPTY: '' }, ['TODOS_KEY', 'EMPTY', 'MISSING'])).toEqual({
      TODOS_KEY: 'rw',
    });
  });
});

// Stack main 13f4732 registers one `todos-<slug>` per Vikunja list store, each sending
// `Bearer ${TODOS_<SLUG>_KEY}` (addon_manifest.instance_key_env), and drops `todos` and TODOS_KEY.
describe('list stores', () => {
  const entry = (slug: string) => ({ url: `http://vikunja:3456/api/v2/mcp`, headers: { Authorization: `Bearer \${${slug}}` } });

  it('names agent servers: the chosen three and every todos-<slug>', () => {
    for (const name of ['opencode', 'searxng', 'todos', 'todos-main', 'todos-bt-remote']) expect(isAgentMcpServer(name)).toBe(true);
    for (const name of ['crm-main', 'mail', 'boundary', 'todos-', 'todos-Main', 'todosx']) expect(isAgentMcpServer(name)).toBe(false);
  });

  it('copies every todos-* entry the default profile has, in name order', () => {
    const defaultConfig = {
      mcp_servers: { 'todos-team': entry('TODOS_TEAM_KEY'), 'crm-main': { url: 'http://twenty' }, opencode: { url: 'http://opencode' }, 'todos-main': entry('TODOS_MAIN_KEY') },
    };
    expect(defaultMcpServerEntries(defaultConfig).map(([key]) => key)).toEqual([
      'mcp_servers.opencode',
      'mcp_servers.todos-main',
      'mcp_servers.todos-team',
    ]);
  });

  it('finds the managed entries an agent has that the default profile no longer has', () => {
    const agent = {
      mcp_servers: { todos: entry('TODOS_KEY'), 'todos-gone': entry('TODOS_GONE_KEY'), 'todos-main': entry('TODOS_MAIN_KEY'), 'crm-x': { url: 'u' }, mine: { url: 'u' } },
    };
    expect(staleAgentMcpEntries(agent, { mcp_servers: { 'todos-main': entry('TODOS_MAIN_KEY') } })).toEqual([
      'mcp_servers.todos',
      'mcp_servers.todos-gone',
    ]);
    // An entry the default profile keeps without a url is gone too.
    expect(staleAgentMcpEntries(agent, { mcp_servers: { 'todos-main': { timeout: 3 } } })).toEqual([
      'mcp_servers.todos',
      'mcp_servers.todos-gone',
      'mcp_servers.todos-main',
    ]);
    expect(staleAgentMcpEntries(null, {})).toEqual([]);
    expect(staleAgentMcpEntries(agent, null)).toEqual([]);
  });

  it('plans the agent .env: new values in, names only stale entries used out', () => {
    const defaultConfig = { mcp_servers: { 'todos-main': entry('TODOS_MAIN_KEY') } };
    const agent = {
      mcp_servers: { todos: entry('TODOS_KEY'), 'todos-gone': entry('SHARED_KEY'), mine: { url: 'u', headers: { X: '${SHARED_KEY}' } } },
    };
    expect(agentMcpEnvPlan(defaultConfig, { TODOS_MAIN_KEY: 'new', TODOS_KEY: 'old' }, agent)).toEqual({
      values: { TODOS_MAIN_KEY: 'new' },
      drop: ['TODOS_KEY'],
    });
  });
});

describe('listStoreEnvRefs', () => {
  it('names the variables only the copied todos-<slug> entries reference', () => {
    const config = {
      mcp_servers: {
        'todos-main': { url: 'http://vikunja:3456/api/v2/mcp', headers: { Authorization: 'Bearer ${TODOS_MAIN_KEY}' } },
        'todos-team': { url: 'https://t.example.com/api/v2/mcp', headers: { Authorization: 'Bearer ${TODOS_TEAM_KEY}' } },
        todos: { url: 'http://vikunja:3456/api/v2/mcp', headers: { Authorization: 'Bearer ${TODOS_KEY}' } },
        mine: { url: 'https://x.example.com', headers: { Authorization: 'Bearer ${TODOS_API_KEY}' } },
      },
    };
    expect(listStoreEnvRefs(config)).toEqual(['TODOS_MAIN_KEY', 'TODOS_TEAM_KEY']);
    expect(listStoreEnvRefs(null)).toEqual([]);
    expect(listStoreEnvRefs({ mcp_servers: 'x' })).toEqual([]);
  });
});
