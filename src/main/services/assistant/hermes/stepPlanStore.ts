import { isDeepStrictEqual } from 'node:util';
import Store from 'electron-store';
import {
  changedStep,
  changesStart,
  newStoredPlan,
  STEP_PLAN_FORMAT,
  type PlanProposal,
  type PlanRunState,
  type PlanView,
  type StepChange,
  type PlanRunChangedEvent,
  type StoredPlan,
} from '../../../../shared/stepPlans';
import { isRecord } from '../../../../shared/utils/isRecord';
import { resolveStoredSessionId, sessionIdsOf } from './hermesAgentStore';

/**
 * The plans agents proposed in chats, with the rules the user set (ADR 0086 §4), by chat and then by
 * tool call id. Hermes keeps call ids unique within a chat only. A plan is stored when its card first
 * shows, so a live turn and a reloaded transcript take the same path.
 */
interface StepPlanState {
  /** `unknown`, since a newer Boundary may have written a plan this one can't read. */
  chats: Record<string, Record<string, unknown>>;
}

let opened: Store<StepPlanState> | null = null;

function store(): Store<StepPlanState> {
  opened ??= new Store<StepPlanState>({ name: 'step-plans', defaults: { chats: {} } });
  return opened;
}

/** Vitest only: read the file again with nobody listening, as a restart does. */
export function reopenStepPlanStoreForTests(): void {
  opened = null;
  runListeners.clear();
  deletedListeners.clear();
}

/** A stored plan that has a run, with where it is kept. */
export interface PlanWithRun {
  chatKey: string;
  callId: string;
  plan: StoredPlan & { run: PlanRunState };
}

const runListeners = new Set<(event: PlanRunChangedEvent) => void>();

/** Called after each change to a stored run, and when a plan with a run moves to another chat. */
export function onPlanRunChanged(listener: (event: PlanRunChangedEvent) => void): () => void {
  runListeners.add(listener);
  return () => runListeners.delete(listener);
}

function runChanged(chatKey: string, callId: string, plan: StoredPlan): void {
  const event: PlanRunChangedEvent = { sessionIds: sessionIdsOf(chatKey), callId, view: { state: 'ok', plan } };
  for (const listener of [...runListeners]) listener(event);
}

const deletedListeners = new Set<(sessionIds: string[]) => void>();

/** Called with every id of chats that were deleted, before their plans go. */
export function onPlanChatsDeleted(listener: (sessionIds: string[]) => void): () => void {
  deletedListeners.add(listener);
  return () => deletedListeners.delete(listener);
}

const hasRun = (stored: unknown): boolean => {
  const view = viewOf(stored);
  return view?.state === 'ok' && Boolean(view.plan.run);
};

/**
 * Two chats' plans as one. On a shared call id the later chat's plan wins, except over one that has
 * a run: losing that would leave the run with no plan.
 */
function mergePlans(earlier: Record<string, unknown>, later: Record<string, unknown>): Record<string, unknown> {
  const merged = { ...earlier };
  for (const [callId, plan] of Object.entries(later)) {
    if (!hasRun(merged[callId]) || hasRun(plan)) merged[callId] = plan;
  }
  return merged;
}

/**
 * The chat's plans, under its stored id. Plans saved under a runtime id before the chat had a stored
 * one move to it, because the table that ties the two forgets old runtime ids.
 */
function chatPlans(sessionId: string): { key: string; plans: Record<string, unknown> } {
  const key = resolveStoredSessionId(sessionId);
  const chats = store().get('chats');
  const others = sessionIdsOf(sessionId).filter((id) => id !== key && id in chats);
  if (others.length === 0) return { key, plans: chats[key] ?? {} };
  const plans = [...others.map((id) => chats[id]), chats[key] ?? {}].reduce(mergePlans, {});
  const next = { ...chats, [key]: plans };
  for (const id of others) delete next[id];
  store().set('chats', next);
  return { key, plans };
}

/** Writes in this version's format, which is how an older plan gets it: on its next change. */
function savePlan(key: string, callId: string, plan: StoredPlan): StoredPlan {
  const saved = { ...plan, format: STEP_PLAN_FORMAT };
  const chats = store().get('chats');
  store().set('chats', { ...chats, [key]: { ...chats[key], [callId]: saved } });
  return saved;
}

function viewOf(stored: unknown): PlanView | null {
  if (!isRecord(stored) || typeof stored.format !== 'number') return null;
  if (stored.format > STEP_PLAN_FORMAT) return { state: 'newer' };
  return { state: 'ok', plan: stored as unknown as StoredPlan };
}

/** The stored plan for a proposal, saved now when the chat has none under that call. */
export function openStepPlan(sessionId: string, callId: string, proposal: PlanProposal): PlanView {
  const { key, plans } = chatPlans(sessionId);
  const view = viewOf(plans[callId]);
  if (view) return view;
  return { state: 'ok', plan: savePlan(key, callId, newStoredPlan(proposal)) };
}

/**
 * Makes one change to one step. Null when there is no such step, the change can't be saved, or a
 * run has already started the step, or read what the change is about.
 */
export function changeStepPlan(
  sessionId: string,
  callId: string,
  stepId: string,
  change: StepChange
): PlanView | null {
  const { key, plans } = chatPlans(sessionId);
  const view = viewOf(plans[callId]);
  if (view?.state !== 'ok') return view;
  const step = view.plan.nodes.find((node) => node.id === stepId);
  const reached = view.plan.run?.steps[stepId];
  if (reached && (reached.state !== 'waiting' || (reached.startRead && changesStart(change)))) return null;
  const next = step && changedStep(step, change);
  if (!next) return null;
  const plan = { ...view.plan, nodes: view.plan.nodes.map((node) => (node === step ? next : node)) };
  return { state: 'ok', plan: savePlan(key, callId, plan) };
}

/** The stored plan as the card shows it; null when the chat has none under that call. */
export function readStepPlan(sessionId: string, callId: string): PlanView | null {
  return viewOf(chatPlans(sessionId).plans[callId]);
}

/** Gives a stored plan its run. False when there is no plan it can read, or it already has one. */
export function attachRun(sessionId: string, callId: string, run: PlanRunState): boolean {
  const { key, plans } = chatPlans(sessionId);
  const view = viewOf(plans[callId]);
  if (view?.state !== 'ok' || view.plan.run) return false;
  runChanged(key, callId, savePlan(key, callId, { ...view.plan, run }));
  return true;
}

/** Takes back a run that never started, so the plan can be run again. */
export function detachRun(runId: string): void {
  const found = planOfRun(runId);
  if (!found) return;
  const { run: _run, ...plan } = found.plan;
  runChanged(found.chatKey, found.callId, savePlan(found.chatKey, found.callId, plan));
}

/** Every stored plan with a run this version can read. */
export function plansWithRuns(): PlanWithRun[] {
  return Object.entries(store().get('chats')).flatMap(([chatKey, plans]) =>
    Object.entries(plans).flatMap(([callId, stored]) => {
      const view = viewOf(stored);
      if (view?.state !== 'ok' || !view.plan.run) return [];
      return [{ chatKey, callId, plan: { ...view.plan, run: view.plan.run } }];
    })
  );
}

/** The plan a run is of, wherever its chat's plans have moved to. */
export function planOfRun(runId: string): PlanWithRun | null {
  return plansWithRuns().find(({ plan }) => plan.run.id === runId) ?? null;
}

export function updateRun(runId: string, change: (run: PlanRunState) => PlanRunState): void {
  const found = planOfRun(runId);
  if (!found) return;
  const run = change(found.plan.run);
  if (isDeepStrictEqual(run, found.plan.run)) return;
  runChanged(found.chatKey, found.callId, savePlan(found.chatKey, found.callId, { ...found.plan, run }));
}

/** A chat's session was replaced by another: its plans go with it (`mergePlans`), and so does a run held in it. */
export function moveStepPlans(fromId: string, toId: string): void {
  const from = chatPlans(fromId);
  const to = chatPlans(toId);
  if (from.key !== to.key) {
    for (const { plan } of plansWithRuns()) {
      if (plan.run.sessionId === from.key) updateRun(plan.run.id, (run) => ({ ...run, sessionId: to.key }));
    }
  }
  if (from.key === to.key || Object.keys(from.plans).length === 0) return;
  const { [from.key]: _moved, ...chats } = store().get('chats');
  store().set('chats', { ...chats, [to.key]: mergePlans(from.plans, to.plans) });
  for (const { chatKey, callId, plan } of plansWithRuns()) {
    if (chatKey === to.key && callId in from.plans) runChanged(chatKey, callId, plan);
  }
}

/**
 * Removes the plans of deleted chats: they hold what was said there. A run of one of them, or one
 * whose own chat was deleted, is stopped first (`onPlanChatsDeleted`).
 */
export function deleteStepPlans(sessionIds: readonly string[]): void {
  const all = [...new Set(sessionIds.flatMap(sessionIdsOf))];
  for (const listener of [...deletedListeners]) listener(all);
  const chats = { ...store().get('chats') };
  const ids = all.filter((id) => id in chats);
  if (ids.length === 0) return;
  for (const id of ids) delete chats[id];
  store().set('chats', chats);
}
