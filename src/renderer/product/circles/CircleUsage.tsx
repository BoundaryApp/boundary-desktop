import React, { useState } from 'react';
import {
  limitFor,
  usedToday,
  type CircleLimit,
  type CircleLimits,
  type CirclesState,
} from '@boundary/circles/shared';
import { localDay } from '../../../shared/utils/localDay';
import { formatTokenCount } from '../../../shared/utils/format';
import { Input } from '../../components/ui/input';
import { CircleButton } from './CircleControls';
import { useAction } from './useCircles';
import { NativeSelect } from '../../components/ui/native-select';
import { THIS_HOST } from '../thisHost';

/**
 * Usage and limits (ADR 0034 §5). A provider sees every member's day; a member sees only their
 * own use of a provider. Both come from counts on this device.
 */

const NO_LIMITS: CircleLimits = { everyone: {}, members: {} };

function describeLimit(limit: CircleLimit): string {
  const parts = [
    limit.requestsPerDay ? `${limit.requestsPerDay} requests` : null,
    limit.tokensPerDay ? `${formatTokenCount(limit.tokensPerDay)} tokens` : null,
    limit.concurrent ? `${limit.concurrent} at once` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : 'None';
}

const FIELDS = [
  { field: 'requestsPerDay', label: 'Requests a day' },
  { field: 'tokensPerDay', label: 'Tokens a day' },
  { field: 'concurrent', label: 'At once' },
] as const;

function LimitFields({ name, limit, onSave, busy }: { name: string; limit: CircleLimit; onSave: (limit: CircleLimit) => void; busy: boolean }) {
  const [draft, setDraft] = useState<Record<string, string>>(() =>
    Object.fromEntries(FIELDS.map(({ field }) => [field, limit[field] ? String(limit[field]) : '']))
  );
  const save = (): void => {
    const next: CircleLimit = {};
    for (const { field } of FIELDS) {
      const value = Number(draft[field]);
      if (Number.isSafeInteger(value) && value > 0) next[field] = value;
    }
    onSave(next);
  };
  return (
    <div className="flex flex-wrap items-end gap-2">
      <span className="grid max-w-[360px] min-w-0 flex-1 basis-[260px] grid-cols-3 gap-2">
      {FIELDS.map(({ field, label }) => (
        <label key={field} className="flex min-w-0 flex-col gap-1.5 text-xs text-fg-faint">
          {label}
          <Input
            type="number"
            min={1}
            aria-label={`${label} for ${name}`}
            size="sm"
            placeholder="No limit"
            value={draft[field]}
            onChange={(event) => setDraft({ ...draft, [field]: event.target.value })}
          />
        </label>
      ))}
      </span>
      <CircleButton size="panel" variant="secondary" disabled={busy} onClick={save}>
        Save limit
      </CircleButton>
    </div>
  );
}

/** Today's members on Sharing, with who is running or waiting, and the limit for everyone. */
export function SharingUsage({ circles }: { circles: CirclesState }) {
  const action = useAction();
  const { sharing, served, serving } = circles;
  const limits = sharing.limits ?? NO_LIMITS;
  const today = localDay(new Date());
  const names = new Map(
    circles.snapshot.circles.flatMap((circle) => circle.members.map((member) => [member.identity, member.name] as const))
  );
  const counted = served?.day === today ? Object.keys(served.counts) : [];
  const waiting = serving ? [...(serving.running ? [serving.running] : []), ...serving.queued] : [];
  const rows = [...new Set([...waiting, ...counted])];
  const saveEveryone = (everyone: CircleLimit): void => {
    void action.run(() => window.electronAPI.circles.setSharing({ ...sharing, limits: { ...limits, everyone } }));
  };
  return (
    <section aria-label="Usage today" className="flex flex-col gap-3">
      {rows.length ? (
        <div className="wb-circle-box">
        <table className="w-full text-ui text-fg">
          <thead className="text-left text-2xs text-fg-faint">
            <tr>
              <th className="pb-1.5 font-normal">Today</th>
              <th className="pb-1.5 font-normal">Status</th>
              <th className="pb-1.5 text-right font-normal">Requests</th>
              <th className="pb-1.5 text-right font-normal">Tokens</th>
              <th className="pb-1.5 text-right font-normal">Limit</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((identity) => {
              const used = usedToday(served, identity, today);
              const status = serving?.running === identity ? 'Running' : serving?.queued.includes(identity) ? 'Queued' : '';
              return (
                <tr key={identity} className="border-t border-line">
                  <td className="py-1">{names.get(identity) ?? 'Former member'}</td>
                  <td className={`py-1 ${status === 'Running' ? 'text-ok' : 'text-warn'}`}>{status}</td>
                  <td className="py-1 text-right">{used.requests}</td>
                  <td className="py-1 text-right">{formatTokenCount(used.tokens)}</td>
                  <td className="py-1 text-right text-fg-faint">{describeLimit(limitFor(limits, identity))}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        </div>
      ) : (
        <p className="text-xs text-fg-faint">No member has used your models today.</p>
      )}
      <fieldset className="wb-circle-box flex flex-col gap-2">
        <legend>Limit for everyone</legend>
        <LimitFields name="everyone" limit={limits.everyone} busy={action.busy} onSave={saveEveryone} />
        <p className="text-xs text-fg-faint">
          Counts stay on {THIS_HOST} and each member&apos;s own. Limits start over at midnight here, and a member over one moves on
          to their next model.
        </p>
      </fieldset>
      <OnePersonLimit circles={circles} />
      {action.error ? <p className="text-xs text-danger">{action.error}</p> : null}
    </section>
  );
}

/** One member's limit, which replaces the limit for everyone. */
function MemberLimit({ identity, name, circles }: { identity: string; name: string; circles: CirclesState }) {
  const action = useAction();
  const { sharing } = circles;
  const limits = sharing.limits ?? NO_LIMITS;
  const own = limits.members[identity];
  const save = (members: CircleLimits['members']): void => {
    void action.run(() => window.electronAPI.circles.setSharing({ ...sharing, limits: { ...limits, members } }));
  };
  return (
    <section aria-label={`Limit for ${name}`} className="flex flex-col gap-2">
      <h3 className="text-2xs font-medium text-fg-faint">Limit for {name}</h3>
      <LimitFields
        key={own ? 'own' : 'everyone'}
        name={name}
        limit={limitFor(limits, identity)}
        busy={action.busy}
        onSave={(limit) => save({ ...limits.members, [identity]: limit })}
      />
      {own ? (
        <CircleButton
          size="panel"
          variant="secondary"
          disabled={action.busy}
          onClick={() => save(Object.fromEntries(Object.entries(limits.members).filter(([other]) => other !== identity)))}
        >
          Use the limit for everyone
        </CircleButton>
      ) : null}
      {action.error ? <p className="text-xs text-danger">{action.error}</p> : null}
    </section>
  );
}

/**
 * A limit for one person, chosen from everyone in the user's Circles. People who have their own
 * limit are marked, so it can be found and taken off again.
 */
function OnePersonLimit({ circles }: { circles: CirclesState }) {
  const [chosen, setChosen] = useState('');
  const own = (circles.sharing.limits ?? NO_LIMITS).members;
  const people = [
    ...new Map(
      circles.snapshot.circles.flatMap((circle) =>
        circle.members.filter((member) => !member.isMe).map((member) => [member.identity, member.name] as const)
      )
    ),
  ].sort((a, b) => Number(b[0] in own) - Number(a[0] in own) || a[1].localeCompare(b[1]));
  if (!people.length) return null;
  const name = people.find(([identity]) => identity === chosen)?.[1];
  return (
    <div className="flex flex-col gap-2">
      <label className="flex flex-col gap-1.5 text-xs text-fg-faint">
        Limit for one person
        <NativeSelect
          size="sm"
          className="max-w-[260px]"
          value={chosen}
          onChange={(event) => setChosen(event.target.value)}
        >
          <option value="">Choose someone…</option>
          {people.map(([identity, person]) => (
            <option key={identity} value={identity}>
              {identity in own ? `${person} · own limit` : person}
            </option>
          ))}
        </NativeSelect>
      </label>
      {name ? <MemberLimit key={chosen} identity={chosen} name={name} circles={circles} /> : null}
    </div>
  );
}

/** What the user used of a provider's models today, or nothing before their first request. */
export function YourUsage({ identity, circles }: { identity: string; circles: CirclesState }) {
  const used = usedToday(circles.used, identity, localDay(new Date()));
  if (!used.requests) return null;
  return (
    <p className="text-xs text-fg-faint">
      You used {used.requests} {used.requests === 1 ? 'request' : 'requests'} and {formatTokenCount(used.tokens)} tokens today.
    </p>
  );
}
