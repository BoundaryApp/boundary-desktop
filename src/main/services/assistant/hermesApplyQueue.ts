import type { ApplyAssistantLlmResult, HermesApplyStage } from '../../../shared/types/assistantStack';
import { errorText } from '../../../shared/utils/errorText';

/** One apply's options, as the run receives them. */
export interface ApplyRun {
  showProgress: boolean;
  onRestart: Array<() => void>;
  onStage: Array<(stage: HermesApplyStage) => void>;
  /** Stops the run at its next safe point. A restart already under way runs to its end. */
  signal?: AbortSignal;
  /** Restores what the running Hermes started with, after a cancelled apply. */
  restoresRunningHermes: boolean;
}

interface QueuedApply<C> extends ApplyRun {
  connection: C;
  result: Promise<ApplyAssistantLlmResult>;
  start: (result: Promise<ApplyAssistantLlmResult>) => void;
}

/**
 * Single-flight Hermes applies. One runs at a time. A request made during one joins the queued
 * run, which runs once after it with the latest connection asked for; every caller waiting on it
 * gets that run's result. A run that throws resolves as a failed result.
 */
export class HermesApplyQueue<C> {
  private running: Promise<ApplyAssistantLlmResult> | null = null;
  private runningListeners: Array<() => void> = [];
  private next: QueuedApply<C> | null = null;

  constructor(private readonly run: (connection: C, options: ApplyRun) => Promise<ApplyAssistantLlmResult>) {}

  /**
   * Starts a run, or joins the queued one. Joining keeps the queued run's progress if either asked
   * for it, adds this call's listeners, and takes this call's connection, signal and restore flag:
   * the latest request owns the queued run.
   */
  request(connection: C, options: ApplyRun): Promise<ApplyAssistantLlmResult> {
    if (!this.running) return this.start(connection, options);
    if (this.next) {
      this.next.connection = connection;
      this.next.showProgress ||= options.showProgress;
      this.next.onRestart.push(...options.onRestart);
      this.next.onStage.push(...options.onStage);
      this.next.signal = options.signal;
      this.next.restoresRunningHermes = options.restoresRunningHermes;
      return this.next.result;
    }
    let start!: (result: Promise<ApplyAssistantLlmResult>) => void;
    const result = new Promise<ApplyAssistantLlmResult>((resolve) => {
      start = resolve;
    });
    this.next = { ...options, connection, result, start };
    return result;
  }

  /**
   * Waits until no run is going or queued. `onRestart` joins the running run's restart listeners,
   * or fires at once when `restartingNow` (Hermes is already restarting). Nothing waits and
   * nothing fires when no run is going.
   */
  async settle(onRestart: (() => void) | undefined, restartingNow: boolean): Promise<void> {
    if (!this.running) return;
    if (onRestart) {
      if (restartingNow) onRestart();
      else this.runningListeners.push(onRestart);
    }
    while (this.running) await this.running;
  }

  /** Forgets every run, without stopping one. For tests. */
  reset(): void {
    this.running = null;
    this.runningListeners = [];
    this.next = null;
  }

  private start(connection: C, options: ApplyRun): Promise<ApplyAssistantLlmResult> {
    const run = this.run(connection, options).catch((error: unknown) => ({
      success: false as const,
      error: errorText(error),
    }));
    this.running = run;
    this.runningListeners = options.onRestart;
    void run.then(() => {
      const next = this.next;
      this.next = null;
      if (next) next.start(this.start(next.connection, next));
      else this.running = null;
    });
    return run;
  }
}
