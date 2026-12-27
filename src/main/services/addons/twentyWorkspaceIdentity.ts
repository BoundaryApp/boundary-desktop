/**
 * Stores a hosted Twenty workspace's `workspace_id` and own address (`workspace_url`) after it is
 * connected. The Twenty workspaces list opens a workspace at `workspace_url`, and `crm.sh add`
 * stores `<url>/`, which for a server's base address is no workspace's page. From stack v0.3.24
 * `owner_session` (scripts/twenty_admin.py) reads and stores both itself before each owner
 * sign-in (CR 0060 R1), but not at connect.
 *
 * Twenty answers both with the workspace's own API key: `currentWorkspace { id workspaceUrls }` on
 * `<url>/metadata` (not `/graphql`, where the field doesn't exist). The key is read with
 * `addon.sh secret twenty --instance S --level rw|ro`, as a grant on the workspace reads it
 * (circleSharing.ts), held for that one request and never logged. The request runs from this
 * Mac to the address the stack stores, so a Twenty only the stack's computer can reach isn't
 * looked up; the stack's refusal then says what it needs.
 */
import { isRecord } from '../../../shared/utils/isRecord';
import { APP_NAME } from '../../../shared/buildIdentity';
import type { StackFiles } from '../stackHost/types';
import { readInstanceSecret, setInstanceSettings, type StackScripts } from './addonInstances';
import { normalizeTwentyUrl } from './crmScript';
import { hostedWorkspaceIdentity } from './twentyWorkspaces';

/**
 * What a lookup did. `stored` wrote a new id or address; `unchanged` found them already stored;
 * `skipped` is a workspace with nothing to look up (gone, this Mac's own, or used from a Circle).
 * The rest are why nothing was stored: no key the stack would give out, Twenty not answering,
 * Twenty refusing the key, an answer without an id, or `addon.sh configure` failing.
 */
export type WorkspaceIdentityOutcome =
  | 'stored'
  | 'unchanged'
  | 'skipped'
  | 'no_key'
  | 'unreachable'
  | 'refused'
  | 'unexpected'
  | 'store_failed';

export interface WorkspaceIdentityDeps {
  files: StackFiles;
  stack: StackScripts;
  /** Tests replace it; the app uses the global `fetch`. */
  fetch?: typeof fetch;
  /** One metadata-only line per lookup that stores nothing; never a key or an answer body. */
  log?: (message: string, data: Record<string, unknown>) => void;
}

/** A hosted Twenty answers within this, or the lookup counts as unreachable. */
const LOOKUP_TIMEOUT_MS = 15_000;

const WITH_URLS = 'query { currentWorkspace { id workspaceUrls { subdomainUrl customUrl } } }';
const ID_ONLY = 'query { currentWorkspace { id } }';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REFUSAL = /unauthori[sz]ed|unauthenticated|forbidden|not allowed|invalid token/i;

type Answer = { ok: true; id: string; workspaceUrl: string | null } | { ok: false; outcome: 'unreachable' | 'refused' | 'unexpected' };

/** An http(s) address with no credentials or whitespace, or null. */
function webAddress(value: unknown): string | null {
  if (typeof value !== 'string' || /\s/.test(value)) return null;
  try {
    const url = new URL(value);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return null;
    return value;
  } catch {
    return null;
  }
}

async function ask(doFetch: typeof fetch, url: string, key: string, query: string): Promise<Answer | { ok: false; outcome: 'field' }> {
  let response: Response;
  try {
    response = await doFetch(`${url}/metadata`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ query }),
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, outcome: 'unreachable' };
  }
  if (response.status === 401 || response.status === 403) return { ok: false, outcome: 'refused' };
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { ok: false, outcome: response.ok ? 'unexpected' : 'unreachable' };
  }
  if (!isRecord(body)) return { ok: false, outcome: 'unexpected' };
  const errors = Array.isArray(body.errors) ? body.errors : [];
  const workspace = isRecord(body.data) && isRecord(body.data.currentWorkspace) ? body.data.currentWorkspace : null;
  if (!workspace) {
    const messages = errors.map((e) => (isRecord(e) && typeof e.message === 'string' ? e.message : '')).join(' ');
    if (REFUSAL.test(messages)) return { ok: false, outcome: 'refused' };
    // A Twenty whose key can't read workspaceUrls is asked again for the id alone.
    return { ok: false, outcome: errors.length > 0 && query === WITH_URLS ? 'field' : 'unexpected' };
  }
  if (typeof workspace.id !== 'string' || !UUID.test(workspace.id)) return { ok: false, outcome: 'unexpected' };
  const urls = isRecord(workspace.workspaceUrls) ? workspace.workspaceUrls : {};
  return { ok: true, id: workspace.id, workspaceUrl: webAddress(urls.customUrl) ?? webAddress(urls.subdomainUrl) };
}

/**
 * Asks Twenty at `url` which workspace `key` belongs to. Never throws, and nothing it returns
 * repeats the key.
 */
export async function lookUpTwentyWorkspace(doFetch: typeof fetch, url: string, key: string): Promise<Answer> {
  const base = normalizeTwentyUrl(url);
  const first = await ask(doFetch, base, key, WITH_URLS);
  if (!('outcome' in first) || first.outcome !== 'field') return first as Answer;
  const second = await ask(doFetch, base, key, ID_ONLY);
  return 'outcome' in second && second.outcome === 'field' ? { ok: false, outcome: 'unexpected' } : (second as Answer);
}

async function instanceKey(stack: StackScripts, slug: string, given?: { rw?: string; ro?: string }): Promise<string | null> {
  if (given?.rw) return given.rw;
  if (given?.ro) return given.ro;
  try {
    return (await readInstanceSecret(stack, 'twenty', slug, 'rw')) ?? (await readInstanceSecret(stack, 'twenty', slug, 'ro'));
  } catch {
    return null;
  }
}

/**
 * Looks up hosted workspace `slug`'s id and own address with its key and stores whatever differs
 * from what the instance holds, with `addon.sh configure twenty --instance <slug>`. Twenty's
 * answer wins over a stored value: the key decides which workspace the agent reaches. `keys` are
 * the ones just pasted at connect time; otherwise the stack's are read. Never throws.
 */
export async function syncTwentyWorkspaceIdentity(
  deps: WorkspaceIdentityDeps,
  slug: string,
  keys?: { rw?: string; ro?: string }
): Promise<WorkspaceIdentityOutcome> {
  const outcome = await sync(deps, slug, keys);
  if (outcome !== 'stored' && outcome !== 'unchanged' && outcome !== 'skipped') {
    deps.log?.('twenty workspace id not stored', { slug, outcome });
  }
  return outcome;
}

async function sync(deps: WorkspaceIdentityDeps, slug: string, keys?: { rw?: string; ro?: string }): Promise<WorkspaceIdentityOutcome> {
  let stored;
  try {
    stored = await hostedWorkspaceIdentity(deps.files, slug);
  } catch {
    return 'skipped';
  }
  if (!stored) return 'skipped';
  const key = await instanceKey(deps.stack, slug, keys);
  if (!key) return 'no_key';
  const answer = await lookUpTwentyWorkspace(deps.fetch ?? fetch, stored.url, key);
  if ('outcome' in answer) return answer.outcome;
  const fields: Record<string, string> = {};
  if (answer.id !== stored.workspaceId) fields.workspace_id = answer.id;
  if (answer.workspaceUrl && normalizeTwentyUrl(answer.workspaceUrl) !== normalizeTwentyUrl(stored.workspaceUrl)) {
    fields.workspace_url = `${normalizeTwentyUrl(answer.workspaceUrl)}/`;
  }
  if (Object.keys(fields).length === 0) return 'unchanged';
  try {
    await setInstanceSettings(deps.stack, 'twenty', slug, fields);
    return 'stored';
  } catch {
    return 'store_failed';
  }
}

/**
 * The sentence for a stack's `ambiguous_workspace` refusal on `slug`. From stack v0.3.24 it means
 * the stack's own read with the workspace's keys failed and no workspace had its address.
 * Connecting again stores the id and address (syncTwentyWorkspaceIdentity).
 */
export function ambiguousWorkspaceText(slug: string): string {
  return `That owner can enter more than one workspace on this server, so the agent stack can’t tell which one is crm-${slug}. Connect crm-${slug} again with a working read-write key so ${APP_NAME} can store which workspace it is, then try again.`;
}
