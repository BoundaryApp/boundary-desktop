/**
 * `addon.sh list --json` entries and manifest `mcp.instances` blocks for the three add-ons with a
 * `share` block at stack v0.3.21 (`addons/<id>/addon.json` at tag v0.3.21, 3690a8a). The `share`
 * blocks are copied as the manifests write them; `list --json` prints them unchanged.
 */

const TWENTY_SHARE = {
  levels: { read: 'ro', write: 'rw' },
  forward: { methods: ['POST'], path: '', query: ['mode'], headers: { request: [] as string[], response: [] as string[] } },
  memberKeys: {
    create: ['scripts/crm.sh', 'key', 'create', '--json'],
    revoke: ['scripts/crm.sh', 'key', 'revoke', '--json'],
    list: ['scripts/crm.sh', 'key', 'list', '--json'],
  },
  handout: true,
};

const ACTUAL_SHARE = {
  levels: { read: 'ro', write: 'rw' },
  auth: { header: 'Authorization', scheme: 'Bearer', tokens: { ro: 'share/ro.token', rw: 'share/rw.token' } },
  listen: { ro: 'ro-share', rw: 'rw-share' },
  forward: {
    methods: ['POST', 'GET', 'DELETE'],
    path: '',
    query: [] as string[],
    headers: { request: ['Mcp-Session-Id'], response: ['Mcp-Session-Id'] },
  },
  handout: false,
};

const VIKUNJA_SHARE = {
  levels: { read: 'ro', write: 'rw' },
  forward: { methods: ['POST'], path: '', query: [] as string[], headers: { request: [] as string[], response: [] as string[] } },
  memberKeys: {
    create: ['scripts/todo.sh', 'key', 'create', '--json'],
    revoke: ['scripts/todo.sh', 'key', 'revoke', '--json'],
    list: ['scripts/todo.sh', 'key', 'list', '--json'],
  },
  handout: true,
};

const entry = (shortId: string, title: string, noun: string, share: unknown) => ({
  id: `io.github.kaxline.stack.${shortId}`,
  shortId,
  title,
  schema: { settings: [] as unknown[], instances: { name: noun, optional: true, settings: [] as unknown[] } },
  instances: {},
  ...(share === undefined ? {} : { share }),
});

export const LIST_ENTRIES = {
  twenty: entry('twenty', 'Twenty CRM', 'workspace', TWENTY_SHARE),
  actual: entry('actual', 'Actual Budget', 'budget', ACTUAL_SHARE),
  vikunja: entry('vikunja', 'Todo lists', 'list', VIKUNJA_SHARE),
  /** An add-on without a `share` block. */
  caldav: entry('caldav', 'Calendars', 'calendar', undefined),
};

/** Each manifest's `mcp.instances` at v0.3.21 (the agent entry name pattern). */
const MANIFEST_MCP_INSTANCES: Record<string, unknown> = {
  twenty: { name: 'crm-{slug}', url: '{setting:url}/mcp?mode=meta', access: '{setting:access}' },
  actual: { name: 'budget-{slug}', url: 'http://actual-mcp-{access}:3000/{slug}/mcp' },
  vikunja: { name: 'todos-{slug}', url: '{setting:url}/api/v2/mcp', access: '{setting:access}' },
};

/** `addons/<id>/addon.json` text for each add-on in `MANIFEST_MCP_INSTANCES`. */
export const manifestText = (shortId: string): string | null =>
  MANIFEST_MCP_INSTANCES[shortId] === undefined
    ? null
    : JSON.stringify({ id: `io.github.kaxline.stack.${shortId}`, mcp: { instances: MANIFEST_MCP_INSTANCES[shortId] } });
