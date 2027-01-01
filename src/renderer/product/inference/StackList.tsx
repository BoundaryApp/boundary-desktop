import React, { useState } from 'react';
import { inferenceSlotLabel } from '../../../shared/inferenceDisplay';
import type { TrustLevel } from '../../../shared/types/confidential';
import type { InferenceChainEntry, InferenceChainStaleReason, InferenceStack, InferenceStackEntry } from '../../../shared/types/inferenceChain';
import type { CirclesState } from '@boundary/circles/shared';
import type { LlmSlotStatus } from '../../../shared/types/onboarding';
import { formatTokenCount } from '../../../shared/utils/format';
import { Avatar, ProviderClaims } from '../circles';
import { ZoneRing } from '../chat/ZoneRing';
import { zoneName } from '../chat/composerZones';
import { describeChainEntry, entryKey, poolSkip, skippedNote, type ChainContext, type ChainEntryView, type PoolSkip } from './entries';
import type { ModelRouteOption } from './models';
import { PoolDetails } from './PoolDetails';
import { describeStackRow, TURN_ESTIMATE_NOTE, type RoutePill, type StackRowView } from './stackRow';
import { entryState, moveEntry, skipReason, type DryRunStep } from './stack';
import { Button } from '@boundaryapp/ui/button';
import { testSlot } from '../../onboarding/modelConnection';
import './inference.css';
import { errorText } from '../../../shared/utils/errorText';
import { THIS_HOST_TITLE } from '../thisHost';
import { CONFIDENTIAL_COPY } from './confidentialCopy';

/** Who stands behind an entry, for "Trust Maya" and the skip reasons. */
function providerName(entry: InferenceChainEntry, circles: CirclesState): string {
  if (entry.slot === 'local') return 'Your local model';
  if (entry.slot === 'openrouter') return 'OpenRouter';
  if (entry.slot === 'confidential') return 'Confidential';
  if (entry.slot !== 'peer') return inferenceSlotLabel(entry.slot);
  const identity = entry.peer?.providerId;
  for (const circle of circles.snapshot.circles) {
    const named =
      circle.offers.find((offer) => offer.identity === identity)?.name ??
      circle.members.find((member) => member.identity === identity)?.name;
    if (named) return named;
  }
  return 'This member';
}

export interface Rung {
  entry: InferenceChainEntry;
  view: ChainEntryView;
  /** How the row reads: model name, route pill and cost (inference stack spec decision 2). */
  row: StackRowView;
  state: InferenceStackEntry | null;
  slot: LlmSlotStatus | undefined;
  reason: string | null;
  /** A pool held back only by one provider's failed tool test, which the user can run again. */
  retest?: { providerId: string; name: string };
}

const entrySlot = (entry: InferenceChainEntry, ctx: ChainContext): LlmSlotStatus | undefined =>
  entry.slot === 'peer' || entry.slot === 'confidential' ? undefined : ctx.slots[entry.slot];

/**
 * Why an entry with this stale reason (main's, or `staleReason`'s) is skipped now, or null. A pool
 * says which provider holds it back when the renderer has the pools; with pools off it can't tell.
 * 'left-circle' also covers Circles not running, as in `describeChainEntry`, so that is told apart here.
 */
export function entrySkip(
  entry: InferenceChainEntry,
  ctx: ChainContext,
  stale: InferenceChainStaleReason | null
): PoolSkip | null {
  if (entry.slot === 'confidential' && stale === 'pool-no-provider' && ctx.pools) {
    return poolSkip(entry.modelId?.trim() ?? '', ctx.pools);
  }
  if (stale === 'left-circle' && ctx.circles.status !== 'running') return { text: 'Circles aren’t connected' };
  const text = skipReason(stale, entrySlot(entry, ctx), providerName(entry, ctx.circles));
  return text ? { text } : null;
}

/** Each entry with its label, its state from `described`, and why it's skipped now. */
export function buildRungs(entries: InferenceChainEntry[], ctx: ChainContext, described: InferenceStack | null): Rung[] {
  return entries.map((entry, index) => {
    const view = describeChainEntry(entry, ctx, index === 0 ? 'first' : 'fallback');
    const state = entryState(described, entry);
    const skip = entrySkip(entry, ctx, state?.stale ?? null);
    return {
      entry,
      view,
      row: describeStackRow(entry, ctx, state),
      state,
      slot: entrySlot(entry, ctx),
      reason: skip?.text ?? null,
      ...(skip?.retest ? { retest: skip.retest } : {}),
    };
  });
}

/** The inline fix for a skipped entry, when the user can make it here (settings spec decision 9). */
function rungFix(
  rung: Rung,
  circles: CirclesState,
  showSources: () => void
): { label: string; run: () => void | Promise<unknown> } | null {
  const { entry, state, slot } = rung;
  if (state?.stale === 'provider-untrusted' && entry.peer) {
    const identity = entry.peer.providerId;
    const settings = circles.providers[identity] ?? { private: false, trusted: false };
    return {
      label: `Trust ${providerName(entry, circles)}`,
      run: () => void window.electronAPI.circles.setProviderSettings({ identity, ...settings, trusted: true }),
    };
  }
  if (rung.retest) {
    const { providerId, name } = rung.retest;
    return {
      label: `Test ${name} again`,
      run: () => window.electronAPI.confidential.retestTools({ id: providerId }).catch((): undefined => undefined),
    };
  }
  if (entry.slot !== 'peer' && slot?.health === 'unauthorized') {
    return { label: 'Sign in again', run: showSources };
  }
  return null;
}

/**
 * The route's pill (spec decisions 2 and 3): the zone ring, a member's avatar, and the route's
 * name. The ring names its zone to screen readers; the tooltip says who could read it. Outside is
 * drawn like any other zone, never as a warning.
 */
export function RoutePillView({ pill }: { pill: RoutePill }) {
  return (
    <span className="wb-inf-pill" title={`${zoneName(pill.zone)}. ${pill.reason}`}>
      <ZoneRing zone={pill.zone} onThisMac={pill.onThisMac} size={12} />
      {pill.member ? <Avatar name={pill.member.name} seed={pill.member.identity} /> : null}
      <span className="wb-inf-pill-label">{pill.label}</span>
    </span>
  );
}

const OUTCOME_CLASS: Record<DryRunStep['outcome'], string> = {
  answers: ' is-answers',
  skipped: ' is-passed',
  private: ' is-unreached',
  unreached: ' is-unreached',
};

function stepLine(step: DryRunStep): string {
  if (step.outcome === 'answers') return 'Answers now';
  if (step.outcome === 'skipped') return step.reason;
  if (step.outcome === 'private') return CONFIDENTIAL_COPY.privateStopsHere;
  return 'If the one above fails';
}

export interface StackListProps {
  /** The stored order, which moves act on. */
  list: InferenceChainEntry[];
  /** The rungs as drawn, first to last; Inference draws an app switch's target first. */
  rungs: Rung[];
  circles: CirclesState;
  described: InferenceStack | null;
  /** A save or switch is running: nothing moves. */
  locked: boolean;
  selected: string | null;
  onSelect: (key: string) => void;
  onChange: (next: InferenceChainEntry[]) => void;
  onAdd: () => void;
  /** False when the level draws its own Add model button, as Inference's toolbar does. */
  addRow?: boolean;
  /** False while adding can't help, such as when the list's first entry can't be saved. */
  canAdd?: boolean;
  /** Ends the Local row's second line, such as whether it's shared. */
  localNote?: string | null;
  /** Where connecting and signing in happen for this level. */
  showSources: () => void;
  /** Why the level can't save a list, or null; a move that would make one is disabled. */
  refuses?: (next: InferenceChainEntry[]) => string | null;
  /** Draw where a private project's request stops. Off for a level the lock doesn't reach. */
  privacyLine?: boolean;
  steps?: DryRunStep[];
  /** Drawn under a rung, such as an app switch's progress. */
  afterRung?: (index: number) => React.ReactNode;
}

/**
 * One model stack drawn as numbered rungs on a spine (settings spec decision 3), at any level:
 * the app's Chat stack in Inference, a project's stack in its inspector, a chat's own from the
 * composer chip. Each level passes its list, how its entries are described, and how it saves.
 */
export const StackList: React.FC<StackListProps> = ({
  list,
  rungs,
  circles,
  described,
  locked,
  selected,
  onSelect,
  onChange,
  onAdd,
  addRow = true,
  canAdd = true,
  localNote = null,
  showSources,
  refuses = () => null,
  privacyLine = true,
  steps,
  afterRung,
}) => {
  // The rung whose fix is running; a tool test takes up to a minute.
  const [fixing, setFixing] = useState<string | null>(null);
  const lastPrivate = rungs.reduce((at, rung, index) => (rung.state && !rung.state.privateCut ? index : at), -1);
  const showCut = (index: number) => privacyLine && index === lastPrivate && index < rungs.length - 1;
  /** Why a move is refused, or null when it's allowed or there's nowhere to move. */
  const moveRefusal = (index: number, delta: -1 | 1) => {
    const next = moveEntry(list, index, delta);
    return next === list ? null : refuses(next);
  };
  const canMove = (index: number, delta: -1 | 1) => moveEntry(list, index, delta) !== list && moveRefusal(index, delta) === null;
  // A disabled arrow says why under the list. A list the level already refuses is explained by
  // the level itself, so it isn't repeated here.
  const blocked =
    list.length && refuses(list) === null
      ? [...new Set(list.flatMap((_, index) => [moveRefusal(index, -1), moveRefusal(index, 1)]).filter(Boolean))]
      : [];
  return (
    <div className="wb-inf-stack">
      <div className="wb-inf-spine" aria-hidden="true" />
      {privacyLine && described?.noPrivate ? (
        <div className="wb-inf-pline is-top">No private model. Private projects can’t send.</div>
      ) : null}
      <ol aria-label="Model stack, first to last">
        {rungs.map((rung, index) => {
          const key = entryKey(rung.entry);
          const step = steps?.[index];
          const fix = rungFix(rung, circles, showSources);
          return (
            <li key={key}>
              <div className={`wb-inf-rung${selected === key ? ' is-selected' : ''}${step ? OUTCOME_CLASS[step.outcome] : ''}`}>
                <button type="button" className="wb-inf-open" onClick={() => onSelect(key)}>
                  <span className="wb-inf-num">{index + 1}</span>
                  <span className="wb-inf-row-text">
                    <b>{rung.row.name}</b>
                    {/* A reason shown under the pill isn't repeated here; with a fix, the line says why. */}
                    <span>
                      {step
                        ? stepLine(step)
                        : rung.reason
                          ? fix
                            ? rung.view.detail
                            : skippedNote(rung.view, index === 0 ? 'first' : 'fallback')
                          : [rung.row.meta, rung.entry.slot === 'local' ? localNote : null].filter(Boolean).join(' · ')}
                    </span>
                  </span>
                </button>
                <span className="wb-inf-route">
                  <RoutePillView pill={rung.row.pill} />
                  {fix ? null : rung.reason ? (
                    <span className="wb-inf-cost is-warn">{rung.reason}</span>
                  ) : rung.row.cost ? (
                    <span className="wb-inf-cost" title={rung.entry.slot === 'local' ? undefined : TURN_ESTIMATE_NOTE}>
                      {rung.row.cost}
                    </span>
                  ) : null}
                </span>
                {fix ? (
                  <Button
                    variant="secondary"
                    block
                    type="button"
                    className="wb-inf-fix"
                    disabled={fixing === key}
                    onClick={() => {
                      setFixing(key);
                      void Promise.resolve(fix.run()).finally(() => setFixing(null));
                    }}
                  >
                    {fixing === key && rung.retest ? 'Testing…' : fix.label}
                  </Button>
                ) : null}
                <span className="wb-inf-acts">
                  <Button
                    type="button"
                    variant="quiet"
                    size="icon-sm"
                    aria-label={`Move ${rung.row.name} up`}
                    title={moveRefusal(index, -1) ?? undefined}
                    disabled={locked || !canMove(index, -1)}
                    onClick={() => onChange(moveEntry(list, index, -1))}
                  >
                    ↑
                  </Button>
                  <Button
                    type="button"
                    variant="quiet"
                    size="icon-sm"
                    aria-label={`Move ${rung.row.name} down`}
                    title={moveRefusal(index, 1) ?? undefined}
                    disabled={locked || !canMove(index, 1)}
                    onClick={() => onChange(moveEntry(list, index, 1))}
                  >
                    ↓
                  </Button>
                </span>
              </div>
              {afterRung?.(index)}
              {showCut(index) ? <div className="wb-inf-pline">Private projects stop here</div> : null}
            </li>
          );
        })}
      </ol>
      {addRow ? (
        <button type="button" className="wb-inf-add" disabled={locked || !canAdd} onClick={onAdd}>
          <span className="wb-inf-num" aria-hidden="true">+</span>Add model
        </button>
      ) : null}
      <div className="wb-inf-endcap">
        <span className="wb-inf-num" aria-hidden="true">
          –
        </span>
        If none answer, the chat stops and says why
      </div>
      {blocked.map((reason) => (
        <p key={reason} className="wb-inf-note">
          {reason}
        </p>
      ))}
    </div>
  );
};

/** A row's other routes and how the level swaps one in (inference stack spec decision 8). */
export interface RouteSwitch {
  /** The model's other routes, from `alsoAvailable`. */
  routes: ModelRouteOption[];
  /** Why the row can't change to a route here, from `switchRefusal`, or null. */
  refusal: (route: ModelRouteOption) => string | null;
  /** A save or switch is running: nothing changes. */
  locked: boolean;
  /** Replace the row's route with this one, in the same place. */
  onSwitch: (entry: InferenceChainEntry) => void;
}

/**
 * The same model through its other routes, each a pill with its cost of a turn. Choosing one
 * replaces the row's route and keeps its place. A route that can't be chosen says why under it.
 */
function AlsoAvailable({ also }: { also: RouteSwitch }) {
  if (also.routes.length === 0) return null;
  return (
    <>
      <p className="wb-inf-kick">Also available</p>
      <ul className="wb-inf-also" aria-label="Also available">
        {also.routes.map((route) => {
          const refusal = also.refusal(route);
          const note = refusal ?? route.detail;
          // A blocked member or a route that can't serve is a warning; the stack's own rules aren't.
          const warn = route.blocked !== null || (refusal === null && route.detail !== null);
          return (
            <li key={route.key}>
              <button
                type="button"
                className="wb-inf-also-route"
                aria-label={`Switch to ${route.row.pill.label}`}
                disabled={also.locked || refusal !== null}
                onClick={() => also.onSwitch(route.entry)}
              >
                <RoutePillView pill={route.row.pill} />
                <span className="wb-inf-cost" title={route.row.cost && route.kind !== 'local' ? TURN_ESTIMATE_NOTE : undefined}>
                  {route.row.cost ?? 'No price known'}
                </span>
              </button>
              {note ? <span className={`wb-inf-also-why${warn ? ' is-warn' : ''}`}>{note}</span> : null}
            </li>
          );
        })}
      </ul>
      <p className="wb-inf-note">Choose one to switch this row to it. The row keeps its place.</p>
    </>
  );
}

/**
 * The details of one entry (settings spec decision 9): beside the stack, or under it in a sheet.
 * A confidential model shows who serves it instead (inference stack spec decision 4).
 */
export function EntryDetails({
  rung,
  circles,
  canRemove,
  onRemove,
  onClose,
  showSources,
  privateProject = false,
  projectFloor,
  sharing,
  also,
}: {
  rung: Rung;
  circles: CirclesState;
  canRemove: boolean;
  onRemove: () => void;
  onClose: () => void;
  showSources: () => void;
  /** The level belongs to a private project, so a pool ranks with that project's minimum level. */
  privateProject?: boolean;
  /** That project's own minimum level, when it allows lower than Pool settings' private one. */
  projectFloor?: TrustLevel;
  /** Say on the Local entry whether it's shared with Circles; `onChange` opens where that's set, or is null with no Circle. */
  sharing?: { line: string; onChange: (() => void) | null };
  /** The model's other routes under Also available; left out, the section isn't drawn. */
  also?: RouteSwitch;
}) {
  const { entry, view, row, state, slot, reason } = rung;
  const [test, setTest] = useState<{ busy: boolean; result: string | null }>({ busy: false, result: null });
  const source =
    entry.slot === 'local'
      ? THIS_HOST_TITLE
      : entry.slot !== 'peer' && entry.slot !== 'confidential'
        ? `${inferenceSlotLabel(entry.slot)}, in the cloud`
        : view.source;
  // Shared models and pools have no slot of their own to test.
  const slotEntry = entry.slot !== 'peer' && entry.slot !== 'confidential';
  const runTest = async () => {
    if (entry.slot === 'peer' || entry.slot === 'confidential') return;
    setTest({ busy: true, result: null });
    const started = performance.now();
    const result = await testSlot(entry.slot)
      .catch((err: unknown) => ({ success: false as const, error: errorText(err, 'Test failed.') }));
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    setTest({ busy: false, result: result.success ? `Replied in ${seconds}s` : (result.error ?? 'Test failed.') });
  };
  const head = (
    <div className="wb-inf-side-head">
      <h2>{row.name}</h2>
      <Button type="button" variant="quiet" size="icon-sm" aria-label="Close details" onClick={onClose}>
        ×
      </Button>
    </div>
  );
  const removeButton = (
    <Button variant="danger" block type="button" disabled={!canRemove} onClick={onRemove}>
      Remove from stack
    </Button>
  );
  if (entry.slot === 'confidential') {
    return (
      <aside className="wb-inf-side" aria-label="Model details">
        {head}
        <dl className="wb-inf-kv">
          <dt>Route</dt>
          <dd>
            <RoutePillView pill={row.pill} />
          </dd>
          <dt>Status</dt>
          <dd>{reason ?? 'Ready'}</dd>
        </dl>
        <PoolDetails
          modelId={entry.modelId?.trim() ?? ''}
          privateProject={privateProject}
          projectFloor={projectFloor}
          onShowConnections={showSources}
        />
        {also ? <AlsoAvailable also={also} /> : null}
        <div className="wb-inf-bar">{removeButton}</div>
      </aside>
    );
  }
  return (
    <aside className="wb-inf-side" aria-label="Model details">
      {head}
      <dl className="wb-inf-kv">
        <dt>Route</dt>
        <dd>
          <RoutePillView pill={row.pill} />
        </dd>
        <dt>Source</dt>
        <dd>{source}</dd>
        <dt>A turn</dt>
        <dd>{row.cost ?? 'No price known'}</dd>
        <dt>Context</dt>
        <dd>{state?.contextLength ? formatTokenCount(state.contextLength) : 'Unknown'}</dd>
        <dt>Status</dt>
        <dd>{reason ?? 'Ready'}</dd>
        <dt>Private projects</dt>
        <dd>{state?.private ? 'Can use it' : 'Never sent here'}</dd>
        {sharing && entry.slot === 'local' ? (
          <>
            <dt>Sharing</dt>
            <dd>
              {sharing.line}
              {sharing.onChange ? (
                <Button variant="link" type="button" className="ml-1.5 h-auto p-0" aria-label="Change sharing" onClick={sharing.onChange}>
                  Change
                </Button>
              ) : null}
            </dd>
          </>
        ) : null}
      </dl>
      {also ? <AlsoAvailable also={also} /> : null}
      <div className="wb-inf-bar">
        {slotEntry ? (
          <Button variant="secondary" block type="button" disabled={test.busy || !slot?.configured} onClick={() => void runTest()}>
            {test.busy ? 'Testing…' : 'Test'}
          </Button>
        ) : null}
        {removeButton}
      </div>
      {test.result ? (
        <p className="wb-inf-note" role="status">
          {test.result}
        </p>
      ) : null}
      {slotEntry ? (
        <>
          <p className="wb-inf-kick">{entry.slot === 'local' ? 'Model and runtime' : 'Account'}</p>
          <p className="wb-inf-note">
            {entry.slot === 'local' ? (slot?.modelId ?? 'No model chosen') : slot?.configured ? 'Signed in' : 'Not connected'}
          </p>
          <Button variant="secondary" block type="button" onClick={showSources}>
            Manage
          </Button>
        </>
      ) : entry.peer ? (
        <div className="wb-inf-claims">
          <ProviderClaims identity={entry.peer.providerId} name={providerName(entry, circles)} circles={circles} />
        </div>
      ) : null}
    </aside>
  );
}
