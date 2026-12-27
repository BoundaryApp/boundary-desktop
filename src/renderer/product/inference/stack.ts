/**
 * The app's model stack as Inference edits it (settings spec decisions 2 and 3). The store keeps
 * the first entry apart from the rest: a slot as the app default or a shared model, then the
 * fallbacks. Here they are one list, and a change says which of the two saves it needs.
 */
import type {
  InferenceChainEntry,
  InferenceChainStaleReason,
  InferenceStack,
  InferenceStackEntry,
} from '../../../shared/types/inferenceChain';
import { appFirstEntry } from '../../../shared/appFirstEntry';
import { isVisibleChatProvider } from '../../../shared/inferenceDisplay';
import type { InferenceProvidersStatus, InferenceSlotId, LlmSlotStatus } from '../../../shared/types/onboarding';
import type { ResolvedSessionInference } from '../../../shared/types/inference';
import { entryIsPrivate, entryKey, staleReason, type ChainContext } from './entries';

/**
 * The stored stack, first to last. The infrastructure slot never answers chats, so it isn't
 * listed. An entry stored twice (a fallback equal to the first) is listed once, as main plans it.
 */
export function storedStack(status: InferenceProvidersStatus | null): InferenceChainEntry[] {
  if (!status) return [];
  const first = appFirstEntry({
    appDefault: status.appDefault === 'infrastructure' ? null : status.appDefault,
    appDefaultModel: status.appDefaultModel,
    shared: status.appSharedModel,
  });
  if (!first) return [];
  const seen = new Set<string>();
  return [first, ...(status.appFallbacks ?? [])].filter((entry) => {
    const key = resolvedEntryKey(entry, status.slots);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * The order to draw while an app switch runs: its target first from the click, or the previous
 * first entry while it goes back, ahead of what the store holds (settings spec decision 8).
 */
export function shownStack(list: InferenceChainEntry[], first: InferenceChainEntry | null): InferenceChainEntry[] {
  if (!first) return list;
  const rest = list.filter((entry) => entryKey(entry) !== entryKey(first));
  const stored = list.find((entry) => entryKey(entry) === entryKey(first));
  return [stored ?? first, ...rest];
}

export function moveEntry(list: InferenceChainEntry[], index: number, delta: -1 | 1): InferenceChainEntry[] {
  const to = index + delta;
  if (to < 0 || to >= list.length) return list;
  const next = [...list];
  [next[index], next[to]] = [next[to], next[index]];
  return next;
}

export function removeEntry(list: InferenceChainEntry[], index: number): InferenceChainEntry[] {
  return list.filter((_, at) => at !== index);
}

/** The list with the entry at `index` swapped for `entry`, in the same place (inference stack spec decision 8). */
export function replaceEntry(list: InferenceChainEntry[], index: number, entry: InferenceChainEntry): InferenceChainEntry[] {
  return list.map((at, position) => (position === index ? entry : at));
}

/**
 * An entry's key with a slot entry's blank model filled in from the account's own model, so
 * `{ slot }` and `{ slot, modelId }` naming that same model are one entry, as main plans them.
 */
export function resolvedEntryKey(
  entry: InferenceChainEntry,
  slots: Partial<Record<InferenceSlotId, LlmSlotStatus>>
): string {
  if (entry.slot === 'peer' || entry.slot === 'confidential' || entry.modelId?.trim()) return entryKey(entry);
  return entryKey({ ...entry, modelId: slots[entry.slot]?.modelId ?? '' });
}

const sameEntry = (a: InferenceChainEntry | undefined, b: InferenceChainEntry | undefined) =>
  Boolean(a && b && entryKey(a) === entryKey(b));

/**
 * What saving `next` takes: the fallbacks always, and a new first entry when it changed. A new
 * first entry is an app switch, which may restart the assistant; fallbacks apply on the next send.
 * A slot entry becomes first with the model it names, or with none to use the slot's own model.
 */
export function stackChange(
  before: InferenceChainEntry[],
  next: InferenceChainEntry[]
): { first: InferenceChainEntry | null; fallbacks: InferenceChainEntry[] } {
  const [head, ...rest] = next;
  const first =
    head && !sameEntry(head, before[0])
      ? head.slot === 'peer' || head.slot === 'confidential'
        ? head
        : { slot: head.slot, ...(head.modelId?.trim() ? { modelId: head.modelId.trim() } : {}) }
      : null;
  return { first, fallbacks: rest };
}

/** An entry's live state from main's description, matched by key. */
export function entryState(stack: InferenceStack | null, entry: InferenceChainEntry): InferenceStackEntry | null {
  return stack?.entries.find((state) => state.key === entryKey(entry)) ?? null;
}

/**
 * Why an entry is skipped right now, in the words the chat's provenance line uses: the one map
 * from a stale reason (main's, or `staleReason`'s) or a slot's health to a sentence.
 */
export function skipReason(
  stale: InferenceChainStaleReason | null,
  slot: LlmSlotStatus | undefined,
  name: string
): string | null {
  const sentences: Record<InferenceChainStaleReason, string> = {
    'slot-not-configured': 'Not connected',
    'left-circle': 'You left that Circle',
    'offer-withdrawn': `${name} isn’t sharing now`,
    'model-not-offered': `${name} no longer shares it`,
    'provider-untrusted': `You haven’t trusted ${name}`,
    'provider-offline': `${name} is offline`,
    'pool-no-provider': 'No added provider serves this model now',
  };
  if (stale) return sentences[stale];
  if (slot?.health === 'unauthorized') return 'Needs signing in again';
  if (slot?.health === 'unreachable') return 'Not answering';
  return null;
}

export type DryRunStep =
  | { outcome: 'answers' }
  | { outcome: 'skipped'; reason: string }
  | { outcome: 'private' }
  | { outcome: 'unreached' };

/**
 * Walk the stack as a request would, using only what's known now (settings spec decision 4).
 * Nothing is sent: each entry answers, is skipped with its reason, is past a private project's
 * stop, or isn't reached because an earlier one answered.
 */
export function dryRun(
  entries: Array<{ state: InferenceStackEntry | null; reason: string | null }>,
  options: { privateProject: boolean }
): { steps: DryRunStep[]; answeredBy: number | null } {
  let answeredBy: number | null = null;
  const steps = entries.map(({ state, reason }, index): DryRunStep => {
    if (answeredBy !== null) return { outcome: 'unreached' };
    if (options.privateProject && state?.privateCut) return { outcome: 'private' };
    if (reason) return { outcome: 'skipped', reason };
    answeredBy = index;
    return { outcome: 'answers' };
  });
  return { steps, answeredBy };
}

/**
 * Where main cuts a private project's stack (applyPrivacyLock, ADR 0033 §4): the index of the
 * first entry that isn't private, or -1 when every entry is. Entries from the cut on aren't used.
 */
export function privateCutIndex(list: readonly InferenceChainEntry[], ctx: ChainContext): number {
  return list.findIndex((entry) => !entryIsPrivate(entry, ctx));
}

/**
 * A chat's or project's stack described in the renderer, in the shape main gives the app's
 * (describeAppStack), from the slot status and Circles state the renderer already has. Main has
 * no description for these levels, so context sizes are unknown here. Each entry is stale in
 * the order main's staleReason checks, private as main's isPrivate decides, and a private
 * project's request stops at the first entry that isn't private (ADR 0033 §4).
 */
export function describeStackHere(list: InferenceChainEntry[], ctx: ChainContext): InferenceStack {
  const cut = privateCutIndex(list, ctx);
  const entries = list.map((entry, index) => {
    const stale = staleReason(entry, ctx);
    return {
      entry,
      key: entryKey(entry),
      stale,
      private: entryIsPrivate(entry, ctx),
      privateCut: cut >= 0 && index >= cut,
    };
  });
  const kept = entries.filter((state) => !state.privateCut);
  return {
    entries,
    noPrivate: !kept.some((state) => !state.stale || state.stale === 'provider-offline'),
  };
}

/**
 * Whether a chat or project may save `list`: main stores those levels' first entry as a
 * provider (ChatInferenceProvider), so a shared model or pool can only follow it, and a private
 * project's first must be Local (ADR 0033 §4). Only the app's stack may start with either.
 * Returns why not, or null.
 */
export function levelRefuses(list: InferenceChainEntry[], options: { privacyLocked: boolean }): string | null {
  const first = list[0];
  if (!first) return 'Keep at least one model.';
  if (first.slot === 'confidential') {
    return 'A confidential pool can follow Local or a cloud provider here, but can’t come first. To start with one, put it first in Inference, then go back to the Chat stack here.';
  }
  if (first.slot === 'peer') {
    return 'A shared model can follow Local or a cloud provider here, but can’t come first. To start with one, put it first in Inference, then go back to the Chat stack here.';
  }
  if (first.slot !== 'local' && !isVisibleChatProvider(first.slot)) return 'Start with Local or a cloud provider.';
  if (options.privacyLocked && first.slot !== 'local') return 'This project is private, so the first model must be Local.';
  return null;
}

/** The stack a chat resolves to, first to last: the supplying level's, never merged (ADR 0033 §1). */
export function resolvedStack(resolved: ResolvedSessionInference | null): InferenceChainEntry[] {
  if (!resolved?.configured) return [];
  const first: InferenceChainEntry = {
    slot: resolved.slot,
    modelId: resolved.modelId,
    ...(resolved.peer ? { peer: resolved.peer } : {}),
  };
  const seen = new Set([entryKey(first)]);
  return [
    first,
    ...(resolved.fallbacks ?? []).filter((entry) => {
      const key = entryKey(entry);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
  ];
}
