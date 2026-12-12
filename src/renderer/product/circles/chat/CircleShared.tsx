import React from 'react';
import { Cpu, Users } from 'lucide-react';
import {
  LOCAL_TWENTY_SERVICE,
  serviceKindOf,
  type CircleProviderSettings,
  type CircleSnapshot,
  type SharedServicesView,
} from '@boundary/circles/shared';
import { Callout } from '../../../components/ui/alert';
import { openInference } from '../../inference/inferenceNavigation';
import { openAddonPage, openTwenty, sharedRowId } from '../../addons/addonNavigation';
import type { ShareWords } from '../../addons/SharedServices';
import { isAddonId, type AddonId } from '../../../../shared/types/addons';
import { OnlineDot } from './onlineDot';

/** Where a row opens: an add-on's page at a row, or Inference, at a person when one is named. */
type SharedTarget = { kind: 'addon'; addon: AddonId; title: string; row: string } | { kind: 'inference'; person?: string };

/** One thing shared in a Circle, as its **Shared** section and a person's view list it. */
export interface SharedRow {
  key: string;
  kind: 'addon' | 'model';
  /** The provider's identity; null for what this user shares. */
  owner: string | null;
  ownerName: string;
  title: string;
  /** Model ids, shown in mono before `line`. */
  models?: string;
  line: string;
  /** The provider's presence; null for this user's own rows. */
  online: boolean | null;
  target: SharedTarget;
  /** This user's instances only: members of the Circle with no access, and where to give it. */
  noAccess?: { names: string[]; addon: AddonId; share: { service: string; circle: string } };
}

const KIND_ORDER = { addon: 0, model: 1 } as const;

function allows(levels: string[]): string {
  return levels.includes('write') ? 'Changes allowed' : 'Look things up only';
}

/** The add-on a service id belongs to and its words; null for one the catalog doesn't word. */
function addonOf(service: string, words: Record<string, ShareWords>): { id: AddonId; words: ShareWords; slug: string } | null {
  const parsed = serviceKindOf(service);
  if (!parsed || !isAddonId(parsed.kind) || !words[parsed.kind]) return null;
  return { id: parsed.kind, words: words[parsed.kind], slug: parsed.slug };
}

/** This user's instance: Twenty as before, another add-on's `main` by its name, others by noun and slug. */
function ownTitle(service: string, addon: { id: AddonId; words: ShareWords; slug: string }): string {
  if (addon.id === 'twenty') return service === LOCAL_TWENTY_SERVICE ? 'Your Twenty' : `Your Twenty (${addon.slug})`;
  return addon.slug === 'main' ? `Your ${addon.words.title}` : `Your ${addon.words.noun} (${addon.slug})`;
}

/**
 * What people share in one Circle (ADR 0048 §6, ADR 0043 §5): this user's own first, then by
 * person, add-ons before models. Read-only; each row opens the page where it is shared or used,
 * the add-on's own page for any add-on with a `share` block (ADR 0076). `words` holds the
 * catalog's words per add-on; shares of an add-on it lacks are left out. A member sees the level
 * the provider allows in the Circle, not their own grant: the offer record carries only that.
 */
export function sharedRows(
  circle: CircleSnapshot,
  view: SharedServicesView,
  providers: Record<string, CircleProviderSettings>,
  words: Record<string, ShareWords>,
): SharedRow[] {
  const rows: SharedRow[] = [];

  for (const sharing of view.sharing) {
    if (sharing.circle !== circle.key || !sharing.offer) continue;
    const addon = addonOf(sharing.service, words);
    if (!addon) continue;
    const offer = sharing.offer;
    const withAccess = sharing.members.filter((member) => member.level);
    const calls = sharing.members.reduce((sum, member) => sum + member.callsToday, 0);
    const without = sharing.members.filter((member) => !member.level).map((member) => member.name);
    const line = !offer.available
      ? 'Paused: members can’t use it'
      : [
          allows(offer.levels),
          sharing.members.length ? `${withAccess.length} of ${sharing.members.length} have access` : 'Nobody else is here yet',
          `${calls} ${calls === 1 ? 'call' : 'calls'} today`,
          ...(sharing.credential === 'instance' ? ['under your key'] : []),
        ].join(' · ');
    rows.push({
      key: `${addon.id}:${sharing.service}`,
      kind: 'addon',
      owner: null,
      ownerName: '',
      title: ownTitle(sharing.service, addon),
      line,
      online: null,
      target: { kind: 'addon', addon: addon.id, title: addon.words.title, row: sharedRowId.sharing(sharing.service, circle.key) },
      ...(without.length
        ? { noAccess: { names: without, addon: addon.id, share: { service: sharing.service, circle: circle.key } } }
        : {}),
    });
  }

  for (const offer of view.offered) {
    if (offer.circle !== circle.key) continue;
    const addon = addonOf(offer.service, words);
    if (!addon) continue;
    const who = offer.providerName;
    const line = !offer.online
      ? `${who}’s Mac is offline`
      : !offer.available
        ? `${who} has paused sharing it`
        : [
            offer.slug ? 'In your agent' : 'Not in your agent',
            allows(offer.levels),
            ...(offer.credential === 'instance' ? [`under ${who}’s key`] : []),
          ].join(' · ');
    rows.push({
      key: `${addon.id}:${offer.provider}:${offer.service}`,
      kind: 'addon',
      owner: offer.provider,
      ownerName: who,
      title: `${who}’s ${offer.name}`,
      line,
      online: offer.online,
      target: { kind: 'addon', addon: addon.id, title: addon.words.title, row: sharedRowId.offered(offer) },
    });
  }

  for (const offer of circle.offers) {
    if (!offer.models.length) continue;
    const models = offer.models.map((model) => model.id).join(', ');
    const plural = offer.models.length > 1 ? 'models' : 'model';
    if (offer.isMine) {
      rows.push({
        key: 'model:me',
        kind: 'model',
        owner: null,
        ownerName: '',
        title: `Your ${plural}`,
        models,
        line: offer.available ? '' : 'Paused: members can’t use it',
        online: null,
        target: { kind: 'inference' },
      });
      continue;
    }
    const who = offer.name;
    const line = !offer.online
      ? `${who}’s Mac is offline`
      : !offer.available
        ? `${who} has paused sharing it`
        : providers[offer.identity]?.trusted
          ? 'Trusted'
          : 'Not trusted yet';
    rows.push({
      key: `model:${offer.identity}`,
      kind: 'model',
      owner: offer.identity,
      ownerName: who,
      title: `${who}’s ${plural}`,
      models,
      line,
      online: offer.online,
      target: { kind: 'inference', person: offer.identity },
    });
  }

  return rows.sort(
    (a, b) =>
      Number(a.owner !== null) - Number(b.owner !== null) ||
      a.ownerName.localeCompare(b.ownerName) ||
      KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
      a.title.localeCompare(b.title),
  );
}

function open(target: SharedTarget): void {
  if (target.kind === 'addon') openAddonPage(target.addon, { row: target.row });
  else openInference(target.person ? { person: target.person } : {});
}

function names(list: string[]): string {
  if (list.length <= 2) return list.join(' and ');
  return `${list.slice(0, 2).join(', ')} and ${list.length - 2} more`;
}

/** The rows, for the Circle tab's **Shared** section and a person's **Shares**. */
export const SharedRowList: React.FC<{ rows: SharedRow[]; label: string }> = ({ rows, label }) => (
  <ul className="wb-circle-insp-list" aria-label={label}>
    {rows.map((row) => {
      const Icon = row.kind === 'model' ? Cpu : Users;
      const where = row.target.kind === 'addon' ? `on ${row.target.title}’s page` : 'in Inference';
      return (
        <li key={row.key}>
          <button type="button" className="wb-circle-insp-row" onClick={() => open(row.target)}>
            <Icon size={16} aria-hidden className="shrink-0 text-fg-muted" />
            <span className="wb-circle-insp-copy">
              <span>
                {row.title}
                <span className="sr-only"> (opens {where})</span>
              </span>
              <small>
                {row.models ? <span className="wb-circle-insp-mono">{row.models}</span> : null}
                {row.models && row.line ? ' · ' : null}
                {row.line}
              </small>
            </span>
            {row.online === null ? null : <OnlineDot online={row.online} />}
          </button>
          {row.noAccess ? (
            <Callout variant="warn" size="sm" layout="stacked" role={undefined} className="mb-1">
              <p id={`${row.key}-no-access`}>
                {names(row.noAccess.names)} {row.noAccess.names.length === 1 ? 'has' : 'have'} no access yet.
              </p>
              <button
                type="button"
                className="cursor-pointer text-brand hover:underline"
                aria-describedby={`${row.key}-no-access`}
                onClick={() => openAddonPage(row.noAccess!.addon, { share: row.noAccess!.share })}
              >
                Give access…
              </button>
            </Callout>
          ) : null}
        </li>
      );
    })}
  </ul>
);

/**
 * The Circle tab's **Shared** section. Left out when nothing is shared, except for a user who
 * could share this Mac's Twenty here, who gets one link to do it.
 */
export const CircleSharedSection: React.FC<{
  circle: CircleSnapshot;
  view: SharedServicesView;
  providers: Record<string, CircleProviderSettings>;
  words: Record<string, ShareWords>;
}> = ({ circle, view, providers, words }) => {
  const rows = sharedRows(circle, view, providers, words);
  if (!rows.length) {
    const canShare = view.sharing.some((sharing) => sharing.circle === circle.key && sharing.service === LOCAL_TWENTY_SERVICE);
    if (!canShare) return null;
    return (
      <>
        <h3 className="wb-circle-insp-head">Shared</h3>
        <p className="wb-circle-insp-note">
          Nothing is shared in {circle.name}.{' '}
          <button
            type="button"
            className="cursor-pointer text-brand hover:underline"
            onClick={() => openTwenty({ share: { service: LOCAL_TWENTY_SERVICE, circle: circle.key } })}
          >
            Share Twenty…
          </button>
        </p>
      </>
    );
  }
  return (
    <>
      <h3 className="wb-circle-insp-head">Shared</h3>
      <SharedRowList rows={rows} label={`Shared in ${circle.name}`} />
    </>
  );
};
