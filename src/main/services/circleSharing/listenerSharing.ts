/**
 * Sharing an instance of an add-on whose `share` block has `listen` with a Circle, the provider's
 * side (ADR 0076; Actual's budgets at stack v0.3.21). The instance is the service `<add-on>.<slug>`,
 * served through the stack's token-checked loopback listeners: the read-only one for reads and the
 * read-write one for writes. Every grant uses the listener's own token, so changes appear under
 * the provider's login.
 *
 * The listeners run only while some instance of the add-on is shared; the catalog's
 * `listenersSetting` turns them on until the stack names it (change request 0053). An instance the
 * provider's own chats use at `read` is served read-write (`share: "rw"`) only while a write grant
 * needs it. Tokens are read when the gateway needs them and kept in memory only. A stack that can't
 * be read serves no instance, and never stops other add-ons' grants being served.
 */
import type { ServiceUpstream } from '@boundary/circles/main';
import { parseServiceForward, serviceIdOf, serviceKindOf, type ShareLevel } from '@boundary/circles/shared';
import { isAddonScriptFailure, type AddonScriptResult } from '../../../shared/types/addons';
import { errorName } from '../../../shared/utils/errorText';
import {
  listAddonInstances,
  readInstanceSecret,
  setInstanceShare,
  sharedReadWrite,
  shareForwardRules,
  type AddonInstance,
  type StackScripts,
} from '../addons/addonInstances';
import { instanceUpstream } from './instanceUpstream';
import { hostNoun } from '../../../shared/hostRunLabel';

const THIS_HOST = hostNoun(process.platform === 'darwin');

export interface ListenerSharingDeps {
  /** The add-on's short id, such as `actual`. */
  addon: string;
  /** The add-on setting that turns its listeners on (the catalog's `listenersSetting`), for logs. */
  setting: string;
  /** What the page calls the add-on and one instance: `Actual`, `budget`. */
  title: string;
  noun: string;
  /** The stack's scripts, or null while no stack folder resolves. */
  stack(): Promise<StackScripts | null>;
  /** A port on the stack's host as this Mac reaches it. */
  portUrl(port: number): string;
  /** Whether the add-on is turned on; sharing never turns it on. */
  addonOn(): Promise<boolean>;
  /** Whether the listeners are on. */
  listenersOn(): Promise<boolean>;
  /** `configure <add-on>` with the listeners setting, then `enable <add-on>`, under the add-on lock. */
  setListeners(on: boolean): Promise<AddonScriptResult>;
  /** The add-on lock. */
  exclusive<T>(work: () => Promise<T>): Promise<T>;
  /** Metadata only: never a token. */
  log(message: string, data: Record<string, unknown>): void;
}

export interface ListenerSharing {
  /** Every instance this Mac connected, whether or not the listeners are on. */
  shareable(): Promise<Array<{ service: string; name: string }>>;
  upstream(slug: string): Promise<ServiceUpstream | null>;
  keys(slug: string): Promise<{ read?: string; write?: string } | null>;
  /** Readies instance `slug` to be served at `levels`. Throws a sentence when it can't. */
  prepare(slug: string, levels: ShareLevel[]): Promise<void>;
  /** Stops what no grant in `grants` needs any more. Throws when a stack command fails. */
  afterChange(grants: Array<{ service: string; level: ShareLevel }>): Promise<void>;
  /**
   * After the provider changed instance `slug`'s own access, which can stop it being served
   * read-write: readies it for writes again while a grant in `grants` holds write on it.
   */
  accessChanged(slug: string, grants: Array<{ service: string; level: ShareLevel }>): Promise<void>;
}

export function createListenerSharing(deps: ListenerSharingDeps): ListenerSharing {
  const ADDON = deps.addon;
  const NOT_CONNECTED_TEXT = `That ${deps.noun} isn’t connected on ${THIS_HOST} any more.`;
  const NO_WRITE_TEXT = `This ${deps.noun} can’t be shared with changes allowed. Update the agent stack and try again.`;
  const ADDON_OFF_TEXT = `Turn ${deps.title} on before you share a ${deps.noun}.`;
  const UNREACHABLE_TEXT = `${deps.title}’s sharing listeners can’t be reached. Restart the agent stack and try again.`;
  const requireStack = async (): Promise<StackScripts> => {
    const stack = await deps.stack();
    if (!stack) throw new Error(`No agent stack is set up on ${THIS_HOST}.`);
    return stack;
  };

  /** An instance this Mac connected itself; one a Circle shares with this user never is. */
  const own = async (stack: StackScripts, slug: string): Promise<AddonInstance | null> =>
    (await listAddonInstances(stack, ADDON)).find((instance) => instance.slug === slug && !instance.endpoint) ?? null;

  /** One level's listener as the gateway reaches it. */
  const levelUrl = (instance: AddonInstance, url: string | null): string | null =>
    instanceUpstream({ ...instance, url }, deps.portUrl)?.mcpUrl ?? null;

  const ok = (result: AddonScriptResult, fallback: string): void => {
    if (isAddonScriptFailure(result)) throw new Error(result.message || fallback);
  };

  const upstream = async (slug: string): Promise<ServiceUpstream | null> => {
    const stack = await deps.stack();
    if (!stack) return null;
    try {
      const instance = await own(stack, slug);
      const read = instance ? levelUrl(instance, instance.urls.ro) : null;
      if (!instance || !read) return null;
      // Without its rules (Actual keeps sessions: `GET`, `DELETE`, `Mcp-Session-Id`) it can't be served.
      const forward = parseServiceForward(await shareForwardRules(stack, ADDON));
      if (!forward) {
        deps.log('listener forward rules invalid', { addon: ADDON });
        return null;
      }
      return { mcpUrl: read, writeMcpUrl: levelUrl(instance, instance.urls.rw), forward };
    } catch (error) {
      deps.log('listener upstream unreadable', { addon: ADDON, slug, error: errorName(error) });
      return null;
    }
  };

  const prepare = async (slug: string, levels: ShareLevel[]): Promise<void> => {
    const stack = await requireStack();
    // Checked before anything changes: `enable` would turn a stopped add-on back on.
    if (!(await deps.addonOn())) throw new Error(ADDON_OFF_TEXT);
    if (!(await own(stack, slug))) throw new Error(NOT_CONNECTED_TEXT);
    if (!(await deps.listenersOn())) {
      ok(await deps.setListeners(true), `${deps.title}’s sharing listeners couldn’t be turned on.`);
      deps.log('listeners on', { addon: ADDON, setting: deps.setting, why: 'shared' });
    }
    const instance = await own(stack, slug);
    if (!instance) throw new Error(NOT_CONNECTED_TEXT);
    if (levels.includes('write') && !instance.urls.rw) {
      await deps.exclusive(() => setInstanceShare(stack, ADDON, slug, 'rw'));
      deps.log('listener share rw set', { addon: ADDON, slug });
      if (!(await own(stack, slug))?.urls.rw) throw new Error(NO_WRITE_TEXT);
    }
    // An offer goes out with the gateway's rules, so members' listeners keep the add-on's sessions.
    if (!(await upstream(slug))) throw new Error(UNREACHABLE_TEXT);
  };

  return {
    shareable: async () => {
      const stack = await deps.stack();
      if (!stack) return [];
      try {
        return (await listAddonInstances(stack, ADDON))
          .filter((instance) => !instance.endpoint)
          .map((instance) => ({ service: serviceIdOf(ADDON, instance.slug), name: `${deps.title} (${instance.slug})` }));
      } catch (error) {
        deps.log('listener instances unreadable', { addon: ADDON, error: errorName(error) });
        return [];
      }
    },

    upstream,

    keys: async (slug) => {
      const stack = await deps.stack();
      if (!stack) return null;
      try {
        const instance = await own(stack, slug);
        if (!instance) return null;
        const read = instance.levels.ro ? await readInstanceSecret(stack, ADDON, slug, 'ro') : null;
        const write = instance.levels.rw ? await readInstanceSecret(stack, ADDON, slug, 'rw') : null;
        return { ...(read ? { read } : {}), ...(write ? { write } : {}) };
      } catch (error) {
        deps.log('listener keys unreadable', { addon: ADDON, slug, error: errorName(error) });
        return null;
      }
    },

    prepare,

    accessChanged: async (slug, grants) => {
      const service = serviceIdOf(ADDON, slug);
      if (!grants.some((grant) => grant.service === service && grant.level === 'write')) return;
      await prepare(slug, ['read', 'write']);
      deps.log('listener readied after access change', { addon: ADDON, slug });
    },

    afterChange: async (grants) => {
      const held = grants.filter((grant) => serviceKindOf(grant.service)?.kind === ADDON);
      // `share` is set only once the listeners are on, and cleared before they go off, so with no
      // grant of this add-on and the listeners off there is nothing left to undo.
      if (held.length === 0 && !(await deps.listenersOn())) return;
      const stack = await deps.stack();
      if (stack) {
        const writing = new Set(held.filter((grant) => grant.level === 'write').map((grant) => serviceKindOf(grant.service)!.slug));
        // Only Boundary sets `share`, so an instance served that way with no write grant is one it set.
        for (const slug of await sharedReadWrite(stack, ADDON)) {
          if (writing.has(slug)) continue;
          await deps.exclusive(() => setInstanceShare(stack, ADDON, slug, null));
          deps.log('listener share rw cleared', { addon: ADDON, slug });
        }
      }
      if (held.length > 0) return;
      ok(await deps.setListeners(false), `${deps.title}’s sharing listeners couldn’t be turned off.`);
      deps.log('listeners off', { addon: ADDON, setting: deps.setting, why: 'unshared' });
    },
  };
}
