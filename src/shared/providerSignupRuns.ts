import type { CatalogProviderId } from './providerCatalog';
import { APP_NAME } from './buildIdentity';

export const SIGNUP_STEPS = [
  'sign_up_page',
  'account_form',
  'verification',
  'signed_in',
  'key_page',
  'key_created',
  'key_handed_over',
] as const;
export type SignupStep = (typeof SIGNUP_STEPS)[number];

export const SIGNUP_STEP_LABELS: Record<SignupStep, string> = {
  sign_up_page: 'Sign-up page',
  account_form: 'Sign-up form',
  verification: 'Email verification',
  signed_in: 'Signed in',
  key_page: 'Key page',
  key_created: 'Key created',
  key_handed_over: `Key handed to ${APP_NAME}`,
};

export const SIGNUP_REPORT_STATUSES = ['working', 'waiting', 'stopped'] as const;
export type SignupReportStatus = (typeof SIGNUP_REPORT_STATUSES)[number];

/** Longest `reason` or `next` text kept from a report. */
export const SIGNUP_REPORT_TEXT_MAX = 300;

export interface SignupReport {
  step: SignupStep;
  status: SignupReportStatus;
  reason?: string;
  next?: string;
  at: string;
}

/** A run as the renderer sees it: no runId. */
export interface SignupRunRecord {
  catalogId: CatalogProviderId;
  /** The run's chat id. */
  sessionId: string;
  startedAt: string;
  lastReport?: SignupReport;
  connectedAt?: string;
  /** The recipe never reached the chat: Boundary was closed before it was sent. */
  unsent?: true;
}

export type SignupRunView =
  | { state: 'running'; step?: SignupStep }
  | { state: 'waiting' | 'stopped'; step: SignupStep; reason: string; next: string }
  | { state: 'stopped'; noReport: true; step?: SignupStep }
  | { state: 'connected' }
  | { state: 'unsent' };

/** A run older than this is dropped from storage and from the card. */
export const SIGNUP_RUN_MAX_AGE_MS = 24 * 3_600_000;

/** Time between starting a run and the agent's first turn showing as running. */
export const SIGNUP_START_GRACE_MS = 2 * 60_000;

/**
 * What a run is doing now. `runningSessionIds` holds every id of every running
 * turn; the run matches when it contains `run.sessionId`.
 */
export function signupRunView(
  run: SignupRunRecord,
  runningSessionIds: readonly string[],
  now: number,
): SignupRunView {
  if (run.connectedAt) return { state: 'connected' };
  const report = run.lastReport;
  if (runningSessionIds.includes(run.sessionId)) {
    return report ? { state: 'running', step: report.step } : { state: 'running' };
  }
  if (run.unsent) return { state: 'unsent' };
  if (!report) {
    return now - Date.parse(run.startedAt) < SIGNUP_START_GRACE_MS
      ? { state: 'running' }
      : { state: 'stopped', noReport: true };
  }
  if (report.status === 'working') return { state: 'stopped', noReport: true, step: report.step };
  return {
    state: report.status,
    step: report.step,
    reason: report.reason ?? '',
    next: report.next ?? '',
  };
}

/** Reports a sign-up run journals; later ones update the card only in memory. */
export const SIGNUP_REPORTS_JOURNALED_MAX = 100;
