import React, { useEffect, useMemo, useState } from 'react';
import {
  LOCAL_TWENTY_SERVICE,
  serviceKindOf,
  type ShareLevel,
  type OfferedService,
  type SharingCircle,
} from '@boundary/circles/shared';
import type { TwentyAccess } from '../../../shared/types/addons';
import { Callout } from '../../components/ui/alert';
import { Pill } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { NativeSelect } from '../../components/ui/native-select';
import { Field } from '../../components/ui/field';
import { Input } from '../../components/ui/input';
import { PasswordField } from '../../components/ui/password-field';
import { Segmented } from '../../components/ui/segmented';
import { Sheet, SheetConfirmActions } from '../../components/ui/sheet';
import { useSheetAction } from '../../components/ui/use-sheet-action';
import { Panel } from './AddonPanel';
import { ACCESS_LABEL } from './addonCopy';
import { reloadSharedServices, useSharedServices } from './useSharedServices';
import { useAddonListings } from './useAddons';
import { lineFromIpc } from './addonPageActions';
import { clearShareRequest, sharedRowId, useAddonPageRequest, useRequestedRow } from './addonNavigation';

/** What a Circles call shows when it fails without saying why. */
const CIRCLES_FALLBACK = 'That didn’t work.';
import { reloadTwenty } from './useTwenty';
import { ChoiceRow } from '../../components/ui/choice-row';
import { Checkbox } from '../../components/ui/checkbox';
import { STACK_CAPABILITY_MISSING_TEXT } from '../../../shared/stackCapabilities';
import { APP_NAME } from '../../../shared/buildIdentity';
import { useStackCapability } from '../stackCapabilities';
import { THIS_HOST, THIS_HOST_KEYCHAIN } from '../thisHost';

// Shared services on an add-on's page (ADR 0048, ADR 0072, ADR 0076): Twenty's, and the same
// panel for any add-on whose manifest has a `share` block, worded from the catalog.

/** How a page words sharing its add-on, from the catalog's `share` (ADR 0076 §2). */
export interface ShareWords {
  /** The add-on's short id, the kind in its service ids. */
  addon: string;
  /** What the page calls the add-on: `Twenty`, `Actual Budget`, `Todo lists`. */
  title: string;
  /** One instance, in lower case: `workspace`, `budget`, `list`. */
  noun: string;
  /** Several, as a sentence starts: `Workspaces`, `Budgets`, `Lists`. */
  nouns: string;
  /** What the owner signs in with on a remote instance with member keys. */
  ownerField: 'email' | 'username';
  /** Shared through listeners (`share.listen`), where a write share can serve the provider's own agent read-write. */
  listens: boolean;
}

export const TWENTY_WORDS: ShareWords = {
  addon: 'twenty',
  title: 'Twenty',
  noun: 'workspace',
  nouns: 'Workspaces',
  ownerField: 'email',
  listens: false,
};

/** An add-on's words from its catalog entry; null for one the catalog doesn't mark shareable. */
export function shareWordsOf(entry: {
  id: string;
  name: string;
  share?: { noun: string; nouns: string; ownerFields?: readonly ['email' | 'username', 'password']; listenersSetting?: string };
}): ShareWords | null {
  if (!entry.share) return null;
  if (entry.id === 'twenty') return TWENTY_WORDS;
  return {
    addon: entry.id,
    title: entry.name,
    noun: entry.share.noun,
    nouns: entry.share.nouns,
    ownerField: entry.share.ownerFields?.[0] ?? 'email',
    listens: Boolean(entry.share.listenersSetting),
  };
}

/** Each shareable add-on's words by its id, from the catalog; Twenty's before the catalog loads. */
export function useShareWordsByAddon(): Record<string, ShareWords> {
  const listings = useAddonListings();
  return useMemo(() => {
    const words: Record<string, ShareWords> = { twenty: TWENTY_WORDS };
    for (const listing of listings ?? []) {
      const found = shareWordsOf(listing.entry);
      if (found) words[found.addon] = found;
    }
    return words;
  }, [listings]);
}

/** This Mac's own server of the add-on: this Mac's Twenty, or another add-on's `main`. */
const isLocal = (service: string): boolean =>
  service === LOCAL_TWENTY_SERVICE || (serviceKindOf(service)?.kind !== 'twenty' && serviceKindOf(service)?.slug === 'main');

type MemberChoice = ShareLevel | 'none';

const MEMBER_LABEL: Record<MemberChoice, string> = {
  none: 'No access',
  read: 'Look things up',
  write: 'Make changes',
};

/** ADR 0072 §7: what a member holding their own key means for removing them. */
const offlineHint = (noun: string): string =>
  `With Works while I’m offline, that member’s Mac keeps their own key and reaches the ${noun} without ${THIS_HOST}. If you remove them, they keep access until ${THIS_HOST} next opens Circles.`;

/** Who has **Works while I'm offline** on in a Circle. */
const offlineOf = (circle: SharingCircle | undefined): Record<string, boolean> =>
  Object.fromEntries((circle?.members ?? []).map((m) => [m.identity, m.offline]));

const levelText = (level: ShareLevel | null): string => (level ? MEMBER_LABEL[level] : MEMBER_LABEL.none);

/** The keys a hosted workspace has, for what it can be shared at (ADR 0072 §4). */
export interface WorkspaceKeys {
  hasReadKey: boolean;
  hasWriteKey: boolean;
}

/**
 * What the sheet says before sharing. A hosted workspace is shared with its own keys unless the
 * provider gives its owner's sign-in (ADR 0072 §3); with the workspace's keys, members' changes
 * carry the provider's key rather than their names.
 */
function shareLede(circle: SharingCircle, workspace: string, memberKeys: boolean, words: ShareWords): string {
  const title = words.title;
  if (isLocal(circle.service) && (memberKeys || circle.service === LOCAL_TWENTY_SERVICE)) {
    return `Members’ agents reach ${THIS_HOST}’s ${title} through you. You see what they look up and write, and each change carries the member’s name in ${title}.`;
  }
  if (memberKeys) {
    return `Members’ agents reach ${workspace} through ${THIS_HOST}, each with a key of their own. You see what they look up and write, and each change carries the member’s name in ${title}. Sharing works only while ${THIS_HOST} is awake with ${APP_NAME} open.`;
  }
  if (words.addon !== 'twenty') {
    return `Members’ agents reach ${workspace} through ${THIS_HOST}, using its own key. You see what they look up and change. Their changes appear under your key, not their names. Sharing works only while ${THIS_HOST} is awake with ${APP_NAME} open.`;
  }
  return `Members’ agents reach ${workspace} through ${THIS_HOST}, using your keys. You see what they look up and write. Their changes appear in Twenty under your key, not their names. Sharing works only while ${THIS_HOST} is awake with ${APP_NAME} open.`;
}

/** The owner's email (or username) and password for a hosted workspace, as typed; never kept in the renderer. */
export interface OwnerLoginDraft {
  email: string;
  password: string;
}

const KEPT_PASSWORD_HINT = `Kept in ${THIS_HOST_KEYCHAIN} to make and remove members’ keys. It doesn’t leave ${THIS_HOST}.`;

/** Email (or username) and password fields for a hosted workspace's owner. */
export const OwnerLoginFields: React.FC<{
  idPrefix: string;
  value: OwnerLoginDraft;
  disabled: boolean;
  field?: 'email' | 'username';
  /** What happens to the password; kept for member keys when left out. */
  passwordHint?: string;
  onChange(next: OwnerLoginDraft): void;
}> = ({ idPrefix, value, disabled, field = 'email', passwordHint = KEPT_PASSWORD_HINT, onChange }) => (
  <>
    <Field label={`Owner’s ${field}`} htmlFor={`${idPrefix}-email`}>
      <Input
        id={`${idPrefix}-email`}
        type={field === 'email' ? 'email' : 'text'}
        autoComplete="off"
        value={value.email}
        disabled={disabled}
        onChange={(event) => onChange({ ...value, email: event.target.value })}
      />
    </Field>
    <Field
      label="Owner’s password"
      htmlFor={`${idPrefix}-password`}
      hint={passwordHint}
    >
      <PasswordField
        id={`${idPrefix}-password`}
        autoComplete="off"
        value={value.password}
        disabled={disabled}
        onChange={(event) => onChange({ ...value, password: event.target.value })}
      />
    </Field>
  </>
);

/** Checks the owner's sign-in with Twenty and keeps it; the line to show when it's refused, or null. */
const saveOwnerLogin = (service: string, login: OwnerLoginDraft): Promise<string | null> =>
  lineFromIpc(() => window.electronAPI.circles.serviceOwnerLogin({ service, ...login }), CIRCLES_FALLBACK);

/** Share one of this Mac's instances of an add-on with one Circle, or change how (ADR 0048 §8). */
export const ShareSheet: React.FC<{
  /** One workspace's entries, one per Circle. */
  circles: SharingCircle[];
  initial: string | null;
  onClose(): void;
  /** What agents see the workspace as, such as `crm-acme`; this Mac's Twenty when left out. */
  workspace?: string;
  /** A hosted workspace's keys. Left out for this Mac's Twenty, which mints a key per member. */
  keys?: WorkspaceKeys;
  /** Opens the connect sheet to add a key to this workspace. */
  onAddKey?: () => void;
  /** Opens the sheet that makes a read-only key from the owner's sign-in. */
  onMakeKey?: () => void;
  /** The add-on's words; Twenty's when left out. */
  words?: ShareWords;
  /** The provider's own agents' access to the instance, for the terminal sentence (decision 4). */
  ownAccess?: ShareLevel;
}> = ({ circles, initial, onClose, workspace, keys, onAddKey, onMakeKey, words = TWENTY_WORDS, ownAccess }) => {
  const [circleKey, setCircleKey] = useState(initial ?? circles.find((c) => !c.offer)?.circle ?? circles[0]?.circle ?? '');
  const circle = circles.find((c) => c.circle === circleKey) ?? circles[0];
  const [write, setWrite] = useState(Boolean(circle?.offer?.levels.includes('write')));
  const [away, setAway] = useState(circle?.offer?.away ?? false);
  const [members, setMembers] = useState<Record<string, MemberChoice>>(() =>
    Object.fromEntries((circle?.members ?? []).map((m) => [m.identity, m.level ?? (circle?.offer ? 'none' : 'read')]))
  );
  const [offline, setOffline] = useState<Record<string, boolean>>(() => offlineOf(circle));
  const [ownerAnswer, setOwnerAnswer] = useState<'yes' | 'no'>('no');
  const [owner, setOwner] = useState<OwnerLoginDraft>({ email: '', password: '' });
  const { busy, error, setError, run } = useSheetAction();
  if (!circle) return null;
  const name = workspace ?? words.title;
  // ADR 0072 §3: a hosted workspace can mint a key per member once Boundary has its owner's sign-in.
  const asking = circle.ownerSignIn === 'askable';
  // ADR 0076: an add-on with no keys of its own to share with needs the sign-in before sharing.
  const required = circle.ownerSignIn === 'required';
  const givingLogin = (asking && ownerAnswer === 'yes') || required;
  const memberKeys = circle.credential === 'member' || givingLogin;
  const loginMissing = givingLogin && (!owner.email.trim() || !owner.password);
  // ADR 0072 §4: every offer includes read, so a workspace shared on its own keys needs a read-only one.
  const needsReadKey = !memberKeys && keys !== undefined && !keys.hasReadKey;
  const canWrite = memberKeys || keys === undefined || keys.hasWriteKey;

  const pick = (key: string) => {
    const next = circles.find((c) => c.circle === key);
    if (!next) return;
    setCircleKey(key);
    setWrite(Boolean(next.offer?.levels.includes('write')));
    setAway(next.offer?.away ?? false);
    setMembers(Object.fromEntries(next.members.map((m) => [m.identity, m.level ?? (next.offer ? 'none' : 'read')])));
    setOffline(offlineOf(next));
  };

  const save = async () => {
    if (givingLogin) {
      const refused = await run(() => saveOwnerLogin(circle.service, owner));
      if (refused) {
        void reloadSharedServices();
        return setError(refused);
      }
    }
    const problem = await run(() => lineFromIpc(() =>
      window.electronAPI.circles.serviceShare({
        circle: circle.circle,
        service: circle.service,
        write: write && canWrite,
        away,
        members: Object.fromEntries(
          Object.entries(members).map(([identity, choice]) => [
            identity,
            choice === 'none' ? null : choice === 'write' && !(write && canWrite) ? 'read' : choice,
          ])
        ),
        ...(circle.handout
          ? {
              offline: Object.fromEntries(
                Object.entries(members)
                  .filter(([, choice]) => choice !== 'none')
                  .map(([identity]) => [identity, offline[identity] === true])
              ),
            }
          : {}),
      }), CIRCLES_FALLBACK
    ));
    void reloadSharedServices();
    if (problem) setError(problem);
    else onClose();
  };

  const options = (write && canWrite ? (['none', 'read', 'write'] as const) : (['none', 'read'] as const)).map((value) => ({
    value,
    label: MEMBER_LABEL[value],
  }));

  return (
    <Sheet
      open
      onClose={onClose}
      busy={busy}
      titleId="twenty-share-title"
      title={circle.offer ? `${name} in ${circle.circleName}` : `Share ${name} with a Circle`}
      error={error}
      actions={
        <SheetConfirmActions
          busy={busy}
          onCancel={onClose}
          confirmLabel={busy ? 'Saving…' : circle.offer ? 'Save' : 'Share'}
          confirmDisabled={needsReadKey || loginMissing}
          onConfirm={() => void save()}
        />
      }
    >
      <p className="wb-sheet-lede">{shareLede(circle, name, memberKeys, words)}</p>
      {asking ? (
        <Field
          label={`Can you sign in to this ${words.noun} as an owner with ${words.ownerField === 'email' ? 'an email' : 'a username'} and password?`}
          htmlFor="twenty-share-owner"
          hint={
            givingLogin
              ? `${APP_NAME} makes a key for each member, so ${words.title} shows who made each change, and removing a member removes their key.`
              : `Members use the ${words.noun}’s own keys.`
          }
        >
          <Segmented
            aria-label={`Sign in as the ${words.noun}’s owner`}
            value={ownerAnswer}
            onChange={(value) => setOwnerAnswer(value === 'yes' ? 'yes' : 'no')}
            options={[
              { value: 'yes', label: 'Yes' },
              { value: 'no', label: 'No' },
            ]}
          />
        </Field>
      ) : null}
      {required ? (
        <p className="text-xs text-fg-muted">
          {`Sign in to ${name} as its owner. ${APP_NAME} makes a key for each member, so ${words.title} shows who made each change.`}
        </p>
      ) : null}
      {givingLogin ? (
        <OwnerLoginFields idPrefix="twenty-share-owner" value={owner} disabled={busy} field={words.ownerField} onChange={setOwner} />
      ) : null}
      {needsReadKey ? (
        <Callout variant="warn" className="flex flex-col items-start gap-2">
          <p>
            Add a read-only key first. Members who may only look things up would otherwise get the read-write key, and Twenty
            would let them change records.
          </p>
          {onMakeKey || onAddKey ? (
            <div className="flex flex-wrap gap-2">
              {onMakeKey ? (
                <Button type="button" size="sm" variant="secondary" onClick={onMakeKey}>
                  Make one with the owner’s sign-in…
                </Button>
              ) : null}
              {onAddKey ? (
                <Button type="button" size="sm" variant="secondary" onClick={onAddKey}>
                  Add a read-only key…
                </Button>
              ) : null}
            </div>
          ) : null}
        </Callout>
      ) : null}
      {circles.length > 1 && !initial ? (
        <Field label="Circle" htmlFor="twenty-share-circle">
          <NativeSelect
            id="twenty-share-circle"
            value={circle.circle}
            disabled={busy}
            onChange={(event) => pick(event.target.value)}
          >
            {circles.map((c) => (
              <option key={c.circle} value={c.circle}>
                {c.circleName}
              </option>
            ))}
          </NativeSelect>
        </Field>
      ) : null}
      <Field
        label="Members may"
        htmlFor="twenty-share-levels"
        hint="Allowing changes lets you give it to some members. People who join later get no access until you give it."
      >
        <Segmented
          aria-label="Members may"
          value={write && canWrite ? 'write' : 'read'}
          onChange={(value) => setWrite(value === 'write')}
          options={[
            { value: 'read', label: ACCESS_LABEL.read },
            {
              value: 'write',
              label: ACCESS_LABEL.write,
              disabled: !canWrite,
              title: canWrite ? undefined : `Add a read-write key to this ${words.noun} first`,
            },
          ]}
        />
      </Field>
      {words.listens && write && canWrite && ownAccess === 'read' ? (
        <Callout variant="warn">
          <p>{`Allowing changes also lets your own agent change this ${words.noun} through its terminal, even while its chats may only look things up.`}</p>
        </Callout>
      ) : null}
      {circle.members.length ? (
        <Field label="Each member" htmlFor="twenty-share-members" hint={circle.handout ? offlineHint(words.noun) : undefined}>
          <ul id="twenty-share-members" className="flex flex-col rounded-md border border-line">
            {circle.members.map((member) => {
              const choice = members[member.identity] ?? 'none';
              return (
                <li key={member.identity} className="flex flex-col gap-1 border-t border-line px-2.5 py-1.5 first:border-t-0">
                  <div className="flex items-center justify-between gap-3">
                    <span className="truncate text-ui text-fg">{member.name}</span>
                    <Segmented
                      aria-label={`What ${member.name} may do`}
                      value={choice === 'write' && !(write && canWrite) ? 'read' : choice}
                      onChange={(value) =>
                        setMembers((current) => ({
                          ...current,
                          [member.identity]: value,
                        }))
                      }
                      options={options}
                    />
                  </div>
                  {circle.handout && choice !== 'none' ? (
                    <ChoiceRow
                      control={
                        <Checkbox
                          checked={offline[member.identity] === true}
                          disabled={busy}
                          aria-label={`Works while I’m offline, for ${member.name}`}
                          onChange={(event) => setOffline((current) => ({ ...current, [member.identity]: event.target.checked }))}
                        />
                      }
                      title="Works while I’m offline"
                    />
                  ) : null}
                </li>
              );
            })}
          </ul>
        </Field>
      ) : (
        <p className="text-xs text-fg-faint">Nobody else is in this Circle yet.</p>
      )}
      <ChoiceRow
        control={<Checkbox checked={away} disabled={busy} onChange={(event) => setAway(event.target.checked)} />}
        title={`Keep ${THIS_HOST} awake while ${APP_NAME} is open`}
      />
    </Sheet>
  );
};

/** One Circle an instance is shared with, under its row. */
export const SharedLine: React.FC<{
  circle: SharingCircle;
  onChange(): void;
  words?: ShareWords;
}> = ({ circle, onChange, words = TWENTY_WORDS }) => {
  const { busy, error, setError, run } = useSheetAction();
  const [signingIn, setSigningIn] = useState(false);
  const offer = circle.offer!;
  const withAccess = circle.members.filter((m) => m.level);
  const without = circle.members.length - withAccess.length;
  const rowId = sharedRowId.sharing(circle.service, circle.circle);
  const landing = useRequestedRow<HTMLDivElement>(rowId);

  const stop = async () => {
    await run(async () =>
      setError(
        await lineFromIpc(
          () => window.electronAPI.circles.serviceStopSharing({ circle: circle.circle, service: circle.service }),
          CIRCLES_FALLBACK
        )
      )
    );
    void reloadSharedServices();
  };

  return (
    <div
      ref={landing}
      id={rowId}
      tabIndex={-1}
      aria-label={`Shared with ${circle.circleName}`}
      className="flex w-full flex-col gap-1.5 rounded-md border border-line bg-surface-2 px-3 py-2.5"
    >
      <span className="flex items-center gap-2 text-xs font-medium text-fg">
        Shared with {circle.circleName}
        <Pill>{offer.levels.includes('write') ? 'Changes allowed' : 'Look things up only'}</Pill>
      </span>
      <span className="flex flex-wrap gap-x-3.5 gap-y-1">
        {withAccess.map((m) => (
          <span key={m.identity}>
            {m.name} · {levelText(m.level)} · {m.callsToday} {m.callsToday === 1 ? 'call' : 'calls'} today
          </span>
        ))}
        {without ? (
          <span className="text-fg-faint">{without === 1 ? '1 member has' : `${without} members have`} no access</span>
        ) : null}
      </span>
      <span className="flex flex-wrap items-center gap-3">
        <button type="button" className="cursor-pointer text-brand hover:underline" onClick={onChange}>
          Change…
        </button>
        {offer.away ? <span>Keeps {THIS_HOST} awake while {APP_NAME} is open</span> : null}
        {circle.credential === 'instance' ? <span>Changes appear under your key</span> : null}
        {circle.credential === 'member' && !isLocal(circle.service) ? <span>Each member has their own key</span> : null}
        <button
          type="button"
          disabled={busy}
          className="ml-auto cursor-pointer text-danger hover:underline"
          onClick={() => void stop()}
        >
          {busy ? 'Stopping…' : 'Stop sharing'}
        </button>
      </span>
      {circle.ownerSignIn === 'refused' ? (
        <span className="flex flex-wrap items-center gap-3 text-warn">
          {words.title} refused the owner’s sign-in, so {APP_NAME} can’t make or remove members’ keys here.
          <button type="button" className="cursor-pointer text-brand hover:underline" onClick={() => setSigningIn(true)}>
            Sign in again
          </button>
        </span>
      ) : null}
      {error ? <span className="text-danger">{error}</span> : null}
      {signingIn ? <SignInAgainSheet service={circle.service} words={words} onClose={() => setSigningIn(false)} /> : null}
    </div>
  );
};

/** **Sign in again**: the owner's sign-in for a hosted workspace after Twenty refused the kept one. */
const SignInAgainSheet: React.FC<{ service: string; words: ShareWords; onClose(): void }> = ({ service, words, onClose }) => {
  const [owner, setOwner] = useState<OwnerLoginDraft>({ email: '', password: '' });
  const { busy, error, setError, run } = useSheetAction();
  const submit = async () => {
    const refused = await run(() => saveOwnerLogin(service, owner));
    void reloadSharedServices();
    if (refused) setError(refused);
    else onClose();
  };
  return (
    <Sheet
      open
      onClose={onClose}
      busy={busy}
      titleId="twenty-sign-in-again-title"
      title="Sign in again"
      error={error}
      actions={
        <SheetConfirmActions
          busy={busy}
          onCancel={onClose}
          confirmLabel={busy ? 'Checking…' : 'Sign in'}
          confirmDisabled={!owner.email.trim() || !owner.password}
          onConfirm={() => void submit()}
        />
      }
    >
      <p className="wb-sheet-lede">
        {`Sign in as an owner of this ${words.noun}. ${APP_NAME} then makes keys for members you add and removes the keys of members you took off.`}
      </p>
      <OwnerLoginFields idPrefix="twenty-sign-in-again" value={owner} disabled={busy} field={words.ownerField} onChange={setOwner} />
    </Sheet>
  );
};

/**
 * The name a used instance's agent entry has: the offer's `entry`, or Twenty's `crm-<slug>`.
 * Another add-on's offer without one, because its entry names couldn't be read, shows its slug.
 */
const entryName = (offer: OfferedService): string =>
  offer.entry ?? (serviceKindOf(offer.service)?.kind === 'twenty' ? `crm-${offer.slug ?? ''}` : (offer.slug ?? ''));

const OfferedRow: React.FC<{
  offer: OfferedService;
  access: TwentyAccess | null;
  words: ShareWords;
}> = ({ offer, access, words }) => {
  const { busy, error, setError, run } = useSheetAction();
  const used = offer.slug !== null;
  // Turning one on needs the stack's containers to reach a listener on this machine.
  const canUse = useStackCapability('hostCallbacks') || used;

  const toggle = async (on: boolean, access: TwentyAccess = 'read') => {
    const ref = {
      circle: offer.circle,
      provider: offer.provider,
      service: offer.service,
    };
    await run(async () =>
      setError(
        await lineFromIpc(
          () => (on ? window.electronAPI.circles.serviceUse({ ...ref, access }) : window.electronAPI.circles.serviceStopUsing(ref)),
          CIRCLES_FALLBACK
        )
      )
    );
    void reloadSharedServices();
    if (words.addon === 'twenty') void reloadTwenty();
  };

  const allows = offer.levels.includes('write') ? 'look things up and make changes' : 'look things up';
  // ADR 0048 §7: an untrusted provider's workspace is registered so the agent asks before changes.
  const asks = used && access === 'write' && !offer.trusted ? ` Your agent asks you before each change here until you mark ${offer.providerName} Trusted.` : '';
  const line = !canUse
    ? STACK_CAPABILITY_MISSING_TEXT.hostCallbacks
    : used && offer.direct
    ? `Works while ${offer.providerName}’s Mac is off: your agent reaches the ${words.noun} with your own key.`
    : !offer.available
    ? `${offer.providerName} has paused sharing it.`
    : !offer.online
      ? `Calls say ${offer.providerName}’s Mac is offline until it’s back.`
      : used
        ? `${offer.providerName} sees what your agent looks up and writes here.${
            offer.credential !== 'instance'
              ? ''
              : words.addon === 'twenty'
                ? ` Changes appear in Twenty under ${offer.providerName}’s key.`
                : ` Changes appear under ${offer.providerName}’s key.`
          }`
        : 'Adds its tools to every chat.';

  const rowId = sharedRowId.offered(offer);
  const landing = useRequestedRow<HTMLLIElement>(rowId);

  return (
    <li
      ref={landing}
      id={rowId}
      tabIndex={-1}
      aria-label={`${offer.providerName}’s ${offer.name} in ${offer.circleName}`}
      className="flex flex-col gap-2 border-t border-line py-3 first:border-t-0 first:pt-0"
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="flex items-center gap-2 text-ui font-medium text-fg">
          {offer.providerName}’s {offer.name}
          {offer.online ? <Pill>Online</Pill> : <Pill>Offline</Pill>}
          {used ? <span className="font-mono text-2xs font-normal text-fg-muted">{entryName(offer)}</span> : null}
        </span>
        <span className="text-xs text-fg-faint">
          {offer.circleName} · {offer.providerName} lets members {allows}
        </span>
      </div>
      {offer.slug && access ? (
        <div>
          <UsedAccessSwitch offer={offer} value={access} words={words} />
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-fg-muted">
        <ChoiceRow
          control={<Checkbox checked={used} disabled={busy || !canUse} onChange={(event) => void toggle(event.target.checked)} />}
          title="Use in my agent"
        />
        <span>
          {line}
          {asks}
        </span>
        {error ? <span className="w-full text-danger">{error}</span> : null}
      </div>
    </li>
  );
};

/**
 * A used workspace whose Circle this user left, deleted or was removed from, which the stack
 * hasn't unregistered yet (ADR 0048 §9). Its names went with the Circle, so it shows the name
 * the agent sees and **Stop using**.
 */
const GoneRow: React.FC<{ offer: OfferedService; words: ShareWords }> = ({ offer, words }) => {
  const { busy, error, setError, run } = useSheetAction();
  const stop = async () => {
    await run(async () =>
      setError(
        await lineFromIpc(
          () => window.electronAPI.circles.serviceStopUsing({ circle: offer.circle, provider: offer.provider, service: offer.service }),
          CIRCLES_FALLBACK
        )
      )
    );
    void reloadSharedServices();
    if (words.addon === 'twenty') void reloadTwenty();
  };
  return (
    <li
      id={sharedRowId.offered(offer)}
      aria-label={`${entryName(offer)}, Circle no longer here`}
      className="flex flex-col gap-2 border-t border-line py-3 first:border-t-0 first:pt-0"
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="flex items-center gap-2 text-ui font-medium text-fg">
          A shared {offer.name}
          <Pill>Circle no longer here</Pill>
          {offer.slug ? <span className="font-mono text-2xs font-normal text-fg-muted">{entryName(offer)}</span> : null}
        </span>
        <span className="text-xs text-fg-faint">Your agent still lists it, but its calls fail. Stop using it to remove it.</span>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-fg-muted">
        <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => void stop()}>
          Stop using
        </Button>
        {error ? <span className="w-full text-danger">{error}</span> : null}
      </div>
    </li>
  );
};

/** Instances others share with this user (ADR 0048 §6). The caller picks its add-on's offers. */
export const FromYourCircles: React.FC<{
  offered: OfferedService[];
  /** A used instance's access, by slug. */
  accessOf(slug: string): TwentyAccess | null;
  words?: ShareWords;
}> = ({ offered, accessOf, words = TWENTY_WORDS }) =>
  offered.length ? (
    <Panel title="From your Circles" lead={`${words.nouns} people share with you. Your agent reaches them through that person’s Mac.`}>
      <ul className="flex flex-col">
        {offered.map((offer) =>
          offer.gone ? (
            <GoneRow key={`${offer.circle}/${offer.provider}/${offer.service}`} offer={offer} words={words} />
          ) : (
          <OfferedRow
            key={`${offer.circle}/${offer.provider}/${offer.service}`}
            offer={offer}
            access={offer.slug ? accessOf(offer.slug) : null}
            words={words}
          />
          )
        )}
      </ul>
    </Panel>
  ) : null;

/** The offers and shares of add-on `addon` in the services view. */
export const ofAddon = <T extends { service: string }>(rows: T[], addon: string): T[] =>
  rows.filter((row) => serviceKindOf(row.service)?.kind === addon);

/**
 * Where one instance of an add-on is shared, a line per Circle, **Share with a Circle…** and its
 * sheet (ADR 0048 §8, ADR 0076). Shows nothing while the instance can't be shared or Circles has
 * no Circles.
 */
export const SharedWithCircles: React.FC<{
  service: string;
  words: ShareWords;
  /** What agents see the instance as, such as `budget-home`; the add-on's title when left out. */
  workspace?: string;
  ownAccess?: ShareLevel;
  /** A hosted Twenty workspace's keys, and how to add one (ADR 0072 §4). */
  keys?: WorkspaceKeys;
  onAddKey?: () => void;
  onMakeKey?: () => void;
  /** Wraps the lines in a block with this class, left out while the instance has none. */
  className?: string;
}> = ({ service, words, workspace, ownAccess, keys, onAddKey, onMakeKey, className }) => {
  const { sharing: all } = useSharedServices();
  const [sheet, setSheet] = useState<{ circle: string | null } | null>(null);
  const sharing = all.filter((circle) => circle.service === service);
  const shared = sharing.filter((circle) => circle.offer);
  const unshared = sharing.filter((circle) => !circle.offer);
  // A request from a Circle's Shared section opens the sheet at that Circle once the view has it.
  const { share } = useAddonPageRequest();
  const requested = share?.service === service && sharing.some((circle) => circle.circle === share.circle) ? share.circle : null;
  useEffect(() => {
    if (!requested) return;
    setSheet({ circle: requested });
    clearShareRequest();
  }, [requested]);
  const lines = (
    <>
      {shared.map((circle) => (
        <SharedLine key={circle.circle} circle={circle} words={words} onChange={() => setSheet({ circle: circle.circle })} />
      ))}
      {unshared.length ? (
        <button type="button" className="cursor-pointer text-brand hover:underline" onClick={() => setSheet({ circle: null })}>
          {shared.length ? 'Share with another Circle…' : 'Share with a Circle…'}
        </button>
      ) : null}
      {sheet ? (
        <ShareSheet
          circles={sheet.circle ? sharing.filter((c) => c.circle === sheet.circle) : unshared}
          initial={sheet.circle}
          workspace={workspace}
          words={words}
          ownAccess={ownAccess}
          keys={keys}
          onAddKey={
            onAddKey
              ? () => {
                  setSheet(null);
                  onAddKey();
                }
              : undefined
          }
          onMakeKey={
            onMakeKey
              ? () => {
                  setSheet(null);
                  onMakeKey();
                }
              : undefined
          }
          onClose={() => setSheet(null)}
        />
      ) : null}
    </>
  );
  if (className === undefined) return lines;
  return sharing.length ? <div className={className}>{lines}</div> : null;
};

/**
 * **From your Circles** for one add-on's page: its offers only, each used one with its own
 * access switch. A used instance's access comes from the offer unless `accessOf` reads it from
 * somewhere else, as Twenty's page does from its workspace files.
 */
export const AddonFromYourCircles: React.FC<{ words: ShareWords; accessOf?: (slug: string) => TwentyAccess | null }> = ({
  words,
  accessOf,
}) => {
  const { offered } = useSharedServices();
  return (
    <FromYourCircles
      offered={ofAddon(offered, words.addon)}
      words={words}
      accessOf={
        accessOf ??
        ((slug) => offered.find((offer) => offer.slug === slug && serviceKindOf(offer.service)?.kind === words.addon)?.access ?? null)
      }
    />
  );
};

/**
 * A used instance's access; the stack registers it again with the new value. The switch is
 * disabled while a change is saving, so a second click sends nothing.
 */
const UsedAccessSwitch: React.FC<{ offer: OfferedService; value: ShareLevel; words: ShareWords }> = ({ offer, value, words }) => {
  const { busy, error, setError, run } = useSheetAction();
  const setAccess = async (access: ShareLevel) => {
    await run(async () =>
      setError(
        await lineFromIpc(
          () => window.electronAPI.circles.serviceAccess({ circle: offer.circle, provider: offer.provider, service: offer.service, access }),
          'The change didn’t save.'
        )
      )
    );
    void reloadSharedServices();
    // Twenty's page reads a used workspace's access from its workspace file.
    if (words.addon === 'twenty') void reloadTwenty();
  };
  return (
    <>
      <Segmented
        size="sm"
        aria-label={`What your agent may do with ${entryName(offer)}`}
        value={value}
        disabled={busy}
        onChange={(next) => void setAccess(next === 'write' ? 'write' : 'read')}
        options={[
          { value: 'read', label: ACCESS_LABEL.read },
          { value: 'write', label: ACCESS_LABEL.write, disabled: !offer.levels.includes('write') },
        ]}
      />
      {error ? <span className="block text-xs text-danger">{error}</span> : null}
    </>
  );
};

/** Whose key a shared workspace's changes are made with, for the provenance line on a tool call. */
export const keyLine = (offer: OfferedService): string =>
  offer.credential === 'instance' ? `uses ${offer.providerName}’s key` : 'uses your key';

/** Which hosted workspaces are a Circle's shared one, so the hosted list leaves them out. */
export const usedSlugs = (offered: OfferedService[]): Set<string> =>
  new Set(offered.map((offer) => offer.slug).filter((slug): slug is string => slug !== null));

/**
 * The shared instance a tool call went to, from its name. Hermes names MCP tools
 * `mcp__<server>__<tool>` with every character outside `[A-Za-z0-9_]` turned into `_`
 * (`sanitize_mcp_name_component`, Hermes v0.23.1), so `crm-ada-family` is `mcp__crm_ada_family__`.
 * The server is the offer's `entry` (another add-on's, such as `budget-ada-family`) or Twenty's.
 */
export function sharedToolSource(toolName: string, offered: OfferedService[]): OfferedService | null {
  for (const offer of offered) {
    if (!offer.slug) continue;
    const prefix = `mcp__${(offer.entry ?? `crm-${offer.slug}`).replace(/[^A-Za-z0-9_]/g, '_')}__`;
    if (toolName.startsWith(prefix)) return offer;
  }
  return null;
}
