/**
 * An add-on's instances as the stack reports them and changes them (CR 0044 R2–R4, stack
 * v0.3.19): `addon.sh instances <add-on> --json` for each instance's MCP URL as this machine
 * reaches it, `addon.sh secret` for one level's key, which the shared service gateway keeps in
 * memory, `connect --endpoint` and `disconnect` for a service used from a Circle, and
 * `configure --instance` for an instance's trust.
 *
 * A key read or sent here never reaches a log line, an error message or the renderer.
 */
import { isRecord } from '../../../shared/utils/isRecord';
import type { StackCommands } from '../stackHost/types';
import { findListEntry, outcomeText, runAddonScript, runAddonScriptPlain, runScriptJson } from './addonScript';

/** How to run the stack's scripts: the stack host's `runScript` and the scripts' environment. */
export interface StackScripts {
  runScript: StackCommands['runScript'];
  env: NodeJS.ProcessEnv;
}

/** A key level, as the add-on's `mcp.instances.auth.secret` names it. */
export type InstanceLevel = 'ro' | 'rw';

/** One instance of an add-on, without any key. */
export interface AddonInstance {
  slug: string;
  /** Whether the default profile registers it now. */
  on: boolean;
  /** The instance's own level (`read` or `write`), or empty when the add-on has none. */
  access: string;
  trust: 'trusted' | 'untrusted';
  /**
   * The MCP URL for the instance's own level as the stack's host reaches it: a hosted URL as
   * stored, a compose service on `127.0.0.1:<published port>`, or null when it has none.
   */
  url: string | null;
  /**
   * Each level's MCP URL as the stack's host reaches it (`urls`, stack v0.3.20). For Actual each
   * is that server's token-checked loopback listener, null while host ports are off and, for
   * `rw`, while the budget isn't served read-write. Twenty, endpoint instances and stacks before
   * v0.3.20 have one URL, so both levels equal `url`.
   */
  urls: Record<InstanceLevel, string | null>;
  /** Whether each level's key is set. */
  levels: Record<InstanceLevel, boolean>;
  /** Registered by endpoint: a service used from a Circle (CR 0044 R3). */
  endpoint: boolean;
}

const INSTANCES_TIMEOUT_MS = 60_000;
const LIST_TIMEOUT_MS = 60_000;
const SECRET_TIMEOUT_MS = 30_000;

/** The instance in one `instances --json` line, or null when the line isn't one. */
export function parseAddonInstance(value: Record<string, unknown>): AddonInstance | null {
  if (typeof value.slug !== 'string' || !value.slug) return null;
  if (value.url !== null && typeof value.url !== 'string') return null;
  const levels = isRecord(value.levels) ? value.levels : {};
  const url = typeof value.url === 'string' && value.url ? value.url : null;
  const levelUrl = (level: unknown) => (typeof level === 'string' && level ? level : null);
  const urls = isRecord(value.urls) ? { ro: levelUrl(value.urls.ro), rw: levelUrl(value.urls.rw) } : { ro: url, rw: url };
  return {
    slug: value.slug,
    on: value.on === true,
    access: typeof value.access === 'string' ? value.access : '',
    trust: value.trust === 'untrusted' ? 'untrusted' : 'trusted',
    url,
    urls,
    levels: { ro: levels.ro === true, rw: levels.rw === true },
    endpoint: value.endpoint === true,
  };
}

/**
 * Every instance of add-on `sid` that the default profile has a registration line for. Throws
 * when the command fails; the message holds its exit code and last stderr line, never a key.
 */
export async function listAddonInstances(stack: StackScripts, sid: string): Promise<AddonInstance[]> {
  const outcome = await runScriptJson({
    runScript: stack.runScript,
    script: 'addon.sh',
    args: ['instances', sid, '--json'],
    env: stack.env,
    timeoutMs: INSTANCES_TIMEOUT_MS,
  });
  if (outcome.code !== 0) {
    const last = outcome.logTail.at(-1);
    throw new Error(`addon.sh instances ${sid} exited with code ${outcome.code}${last ? `: ${last}` : ''}`);
  }
  return outcome.objects.map(parseAddonInstance).filter((instance): instance is AddonInstance => instance !== null);
}

/**
 * Whether add-on `sid`'s manifest lets a member hold a key `memberKeys` made for them
 * (`share.handout`, stack v0.3.19): the `share` block `addon.sh list --json` includes for an
 * add-on with a valid one. False when the add-on has none or isn't listed; throws when the
 * command fails.
 */
export async function shareHandsOut(stack: StackScripts, sid: string): Promise<boolean> {
  const share = await shareBlock(stack, sid);
  return isRecord(share) && share.handout === true;
}

/**
 * Add-on `sid`'s `share.forward` as the stack printed it (stack v0.3.20: what a provider's gateway
 * may pass on), for the caller to check. Null when the add-on has no `share` block, no `forward`,
 * or isn't listed; throws when the command fails.
 */
export async function shareForwardRules(stack: StackScripts, sid: string): Promise<unknown> {
  const share = await shareBlock(stack, sid);
  return isRecord(share) && share.forward !== undefined ? share.forward : null;
}

/** What `addon.sh list --json` printed. Throws when the command fails. */
export async function addonListJson(stack: StackScripts): Promise<string> {
  const outcome = await runAddonScriptPlain({
    runScript: stack.runScript,
    script: 'addon.sh',
    args: ['list', '--json'],
    env: stack.env,
    timeoutMs: LIST_TIMEOUT_MS,
  });
  if (outcome.code !== 0) throw new Error(`addon.sh list exited with code ${outcome.code}`);
  return outcome.stdout;
}

/** Add-on `sid`'s entry in `addon.sh list --json`, or null when it isn't listed. Throws when the command fails. */
async function listEntry(stack: StackScripts, sid: string): Promise<Record<string, unknown> | null> {
  return findListEntry(await addonListJson(stack), sid);
}

/** The `share` block `addon.sh list --json` includes for an add-on with a valid one. */
async function shareBlock(stack: StackScripts, sid: string): Promise<unknown> {
  return (await listEntry(stack, sid))?.share;
}

/**
 * The instances of add-on `sid` served read-write for sharing (`share: "rw"`, stack v0.3.20), as
 * `addon.sh list --json` reports them. Throws when the command fails.
 */
export async function sharedReadWrite(stack: StackScripts, sid: string): Promise<string[]> {
  const instances = (await listEntry(stack, sid))?.instances;
  if (!isRecord(instances)) return [];
  return Object.entries(instances)
    .filter(([, view]) => isRecord(view) && view.share === 'rw')
    .map(([slug]) => slug);
}

/**
 * One level's key of an instance of an add-on with a `share` block, or null when the stack has
 * none for it (exit 2: no key at that level, no such slug, or no `share` block). Any other exit
 * throws, with the exit code only.
 */
export async function readInstanceSecret(
  stack: StackScripts,
  sid: string,
  slug: string,
  level: InstanceLevel
): Promise<string | null> {
  const outcome = await runAddonScriptPlain({
    runScript: stack.runScript,
    script: 'addon.sh',
    args: ['secret', sid, '--instance', slug, '--level', level],
    env: stack.env,
    timeoutMs: SECRET_TIMEOUT_MS,
  });
  if (outcome.code === 2) return null;
  if (outcome.code !== 0) throw new Error(`addon.sh secret ${sid} exited with code ${outcome.code}`);
  const key = outcome.stdout.trim();
  return key || null;
}

/** Whether the agent asks before each call that isn't annotated read-only (CR 0044 R4). */
export type InstanceTrust = AddonInstance['trust'];

/** What `connect --endpoint` reads on stdin: the access, the trust and the keys. */
export interface EndpointCredentials {
  access: 'read' | 'write';
  trust: InstanceTrust;
  ro: string;
  /** Left out for read access, whose registration keeps only `ro`. */
  rw?: string;
  /**
   * Which key each profile gets (stack v0.3.21). Without it the stack registers the read key on
   * every profile, so an add-on whose URL depends on the level needs it for write access.
   */
  bind?: Readonly<Record<string, InstanceLevel>>;
}

/**
 * The profiles a write registration binds for a shared instance of any add-on (ADR 0076 §3): the
 * ones an owner's own instance gets at `rw`, with the API server kept read-only.
 */
export const SHARE_WRITE_BIND: Readonly<Record<string, InstanceLevel>> = { default: 'rw', browser: 'rw', 'api-server': 'ro' };

const CONNECT_TIMEOUT_MS = 300_000;
const CONFIGURE_TIMEOUT_MS = 60_000;

/**
 * Registers instance `slug` of add-on `sid` as a share another machine serves at `endpoint`
 * (`addon.sh connect --endpoint`, CR 0044 R3). The stack stores the endpoint, access and trust,
 * keeps `ro` and, for `write`, `rw`, and reloads Hermes. `replace` passes `--force`, which
 * replaces an existing instance with the same slug. Throws with the stack's error, never a key.
 */
export async function connectEndpointInstance(
  stack: StackScripts,
  sid: string,
  slug: string,
  endpoint: string,
  credentials: EndpointCredentials,
  replace: boolean
): Promise<void> {
  const outcome = await runAddonScript({
    runScript: stack.runScript,
    script: 'addon.sh',
    args: ['connect', sid, '--instance', slug, '--endpoint', endpoint, ...(replace ? ['--force'] : []), '--json'],
    env: stack.env,
    input: { ...credentials },
    secretKeys: ['ro', 'rw'],
    timeoutMs: CONNECT_TIMEOUT_MS,
  });
  if (outcome.kind !== 'done') throw new Error(`addon.sh connect ${sid} --instance ${slug}: ${outcomeText(outcome)}`);
}

/**
 * Removes instance `slug` of add-on `sid` and its keys, then reloads Hermes (`addon.sh
 * disconnect`). An endpoint instance runs no disconnect hook. A slug the stack doesn't have
 * (`not_found`) counts as removed.
 */
export async function disconnectInstance(stack: StackScripts, sid: string, slug: string): Promise<void> {
  const outcome = await runAddonScript({
    runScript: stack.runScript,
    script: 'addon.sh',
    args: ['disconnect', sid, '--instance', slug, '--json'],
    env: stack.env,
    timeoutMs: CONNECT_TIMEOUT_MS,
  });
  if (outcome.kind === 'done' || (outcome.kind === 'error' && outcome.error === 'not_found')) return;
  throw new Error(`addon.sh disconnect ${sid} --instance ${slug}: ${outcomeText(outcome)}`);
}

/** Runs `addon.sh configure <sid> --instance <slug>` with `fields` on stdin; throws with the exit code and last stderr line. */
async function configureInstance(
  stack: StackScripts,
  sid: string,
  slug: string,
  fields: Record<string, unknown>,
  secretKeys: string[] = []
): Promise<void> {
  const outcome = await runAddonScriptPlain({
    runScript: stack.runScript,
    script: 'addon.sh',
    args: ['configure', sid, '--instance', slug],
    env: stack.env,
    input: fields,
    secretKeys,
    timeoutMs: CONFIGURE_TIMEOUT_MS,
  });
  if (outcome.code === 0) return;
  const last = outcome.stderrTail.at(-1);
  throw new Error(`addon.sh configure ${sid} --instance ${slug} exited with code ${outcome.code}${last ? `: ${last}` : ''}`);
}

/**
 * Stores non-secret settings on an instance with `addon.sh configure <sid> --instance <slug>`,
 * merged into what it holds (`apply_instance` without `--replace`). Doesn't reload Hermes.
 */
export async function setInstanceSettings(stack: StackScripts, sid: string, slug: string, fields: Record<string, string>): Promise<void> {
  await configureInstance(stack, sid, slug, fields);
}

/**
 * Stores one key on an instance with `addon.sh configure <sid> --instance <slug>` and
 * `{"<name>": "<value>"}` on stdin. `configure` merges into the instance (`apply_instance`
 * without replace), so its other settings, keys and `trust`, `share` and `bind` stay, and it runs
 * no connect hook and no Hermes reload; the caller owes the reload.
 */
export async function setInstanceKey(stack: StackScripts, sid: string, slug: string, name: string, value: string): Promise<void> {
  await configureInstance(stack, sid, slug, { [name]: value }, [name]);
}

/**
 * Serves an instance read-write for sharing (`share: "rw"`, stack v0.3.20) or stops (`null`),
 * with `addon.sh configure <sid> --instance <slug>`. No profile's registration changes, so Hermes
 * needs no reload; Actual's launcher picks the change up within 2 seconds.
 */
export async function setInstanceShare(stack: StackScripts, sid: string, slug: string, share: 'rw' | null): Promise<void> {
  await configureInstance(stack, sid, slug, { share });
}

/**
 * Sets an instance's trust with `addon.sh configure <sid> --instance <slug>` and `{"trust": ...}`
 * on stdin. `configure` doesn't reload Hermes; the caller does, once for all its changes.
 */
export async function setInstanceTrust(stack: StackScripts, sid: string, slug: string, trust: InstanceTrust): Promise<void> {
  await configureInstance(stack, sid, slug, { trust });
}
