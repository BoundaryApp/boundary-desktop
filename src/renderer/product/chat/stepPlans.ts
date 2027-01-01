import { useCallback, useEffect, useRef, useState } from 'react';
import { changedStep, type PlanView, type ProposedPlan, type StepChange } from '../../../shared/stepPlans';
import { createIpcStore, followMain, useIpcStore } from '../../lib/ipcStore';

/** Whether step plans are switched on, following changes made in Settings. */
const stepPlansOnStore = createIpcStore<boolean>({
  initial: false,
  start: (store) => {
    const api = window.electronAPI.stepPlans;
    followMain(store, { read: () => api.isOn(), onChange: (apply) => api.onChanged(apply) });
  },
});

export function useStepPlansOn(): boolean {
  return useIpcStore(stepPlansOnStore);
}

/** The plan with one change made, as main will save it. */
function withChange(view: PlanView | null, stepId: string, change: StepChange): PlanView | null {
  if (view?.state !== 'ok') return view;
  const nodes = view.plan.nodes.map((step) => (step.id === stepId ? (changedStep(step, change) ?? step) : step));
  return { state: 'ok', plan: { ...view.plan, nodes } };
}

/**
 * The stored plan behind a card, and how the card changes it. A change shows at once. When main
 * can't save one, the card goes back to what main holds and `error` says so.
 */
export function useStoredPlan(sessionId: string | null, { callId, proposal }: ProposedPlan) {
  const [view, setView] = useState<PlanView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Only the latest request's answer is shown: an earlier one doesn't hold the later change.
  const latest = useRef(0);
  // Changes main has sent. An `open` asked for before one is older than it.
  const heard = useRef(0);

  // Above the `open` effect, so no change falls between asking and listening.
  useEffect(() => {
    if (!sessionId) return;
    return window.electronAPI.stepPlans.onRunChanged((event) => {
      if (event.callId !== callId || !event.sessionIds.includes(sessionId)) return;
      heard.current += 1;
      setView(event.view);
      // Why a change was refused stays: a run's events come often.
      setLoadError(null);
    });
  }, [sessionId, callId]);

  const open = useCallback(async () => {
    if (!sessionId) return;
    const mine = ++latest.current;
    const before = heard.current;
    const result = await window.electronAPI.stepPlans
      .open({ sessionId, callId, proposal })
      .catch((): null => null);
    if (mine !== latest.current) return;
    if (result?.success && result.view) {
      if (before === heard.current) setView(result.view);
      setError(null);
      setLoadError(null);
    } else setLoadError('This plan’s rules couldn’t be loaded.');
  }, [sessionId, callId, proposal]);

  useEffect(() => {
    void open();
  }, [open]);

  const change = useCallback(
    async (stepId: string, next: StepChange) => {
      if (!sessionId) return;
      const mine = ++latest.current;
      const before = heard.current;
      setError(null);
      setView((shown) => withChange(shown, stepId, next));
      const result = await window.electronAPI.stepPlans
        .changeStep({ sessionId, callId, stepId, change: next })
        .catch((): null => null);
      if (result?.success && result.view) {
        if (mine !== latest.current) return;
        // The run moved on meanwhile, so either could be the older one.
        if (before === heard.current) setView(result.view);
        else await open();
        return;
      }
      await open();
      setError('That change couldn’t be saved.');
    },
    [sessionId, callId, open]
  );

  /**
   * Shows the plan main answered a run, an answer or a stop with. Main sends each change of a run
   * before it answers, so once one was heard the answer is never newer.
   */
  const apply = useCallback((answered: PlanView) => {
    if (heard.current === 0) setView(answered);
  }, []);

  return { view, error: error ?? loadError, change, apply };
}
