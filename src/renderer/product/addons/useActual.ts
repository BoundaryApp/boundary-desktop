import type { ActualBudget, ActualBudgetState, ActualOverview } from '../../../shared/types/addons';
import { hostOf } from '../../../shared/utils/endpointUrl';
import { APP_NAME } from '../../../shared/buildIdentity';
import { createOverviewStore, lineFromIpc } from './addonPageActions';
import { ADDON_SLUG_RULE, entryName } from './addonCopy';
import { THIS_HOST, THIS_HOST_TITLE } from '../thisHost';

// Actual Budget's connected budgets, shared by the detail page, the store card and the Services
// rail dot. Main reads the stack's index rows, which carry no password or token, and keeps the
// states the last `budget.sh status` run reported. Status runs when the stack becomes ready and
// when Actual's page opens (spec decision 22); nothing polls.

const overview = createOverviewStore<ActualOverview>({
  name: 'actual',
  read: () => window.electronAPI.addons.actual.overview(),
  refresh: () => window.electronAPI.addons.actual.refresh(),
});

/** Checks every stored sign-in with `budget.sh status`, then shows the result. */
export const refreshActual = overview.refresh;

export const useActualOverview = overview.useOverview;

export const budgetName = (b: Pick<ActualBudget, 'slug'>): string => entryName('actual', b.slug);

/** States that need the person: everything but `ok`, not yet checked, and this Mac's server turned off on purpose. */
export function needsAttention(b: ActualBudget): boolean {
  return b.state !== null && b.state !== 'ok' && b.state !== 'server_off';
}

/** Whether any connected budget needs the person, for the Services dot and the Installed list. */
export function useActualAttention(): boolean {
  const current = useActualOverview();
  return Boolean(current?.budgets.some(needsAttention));
}

/** States whose fix is to sign in again (decision 22, plus a stored encryption password that stopped working). */
export function canSignInAgain(state: ActualBudgetState | null): boolean {
  return state === 'token_expired' || state === 'encryption_password';
}

/** The row's line for a state other than `ok` (the phase 7 table, said of a connected budget). */
export function stateMessage(b: Pick<ActualBudget, 'state' | 'server'>): string | null {
  switch (b.state) {
    case null:
    case 'ok':
      return null;
    case 'token_expired':
      return 'That session has ended. Sign in again.';
    case 'no_access':
      return 'This account can’t open that budget any more.';
    case 'encryption_password':
      return 'This budget is encrypted, and the saved encryption password doesn’t open it. Sign in again with it.';
    case 'server_unreachable':
      return `Couldn’t reach ${serverHost(b.server)}. Check that the server is running.`;
    case 'timeout':
      return 'The server didn’t answer within 45 seconds.';
    case 'server_off':
      return `${THIS_HOST_TITLE}’s Actual server is off. Turn it on to use this budget.`;
    case 'unknown':
      return `The stack reported a state ${APP_NAME} doesn’t know.`;
  }
}

/** The server's host for a message: `this Mac’s server` for `local`. */
const serverHost = (server: string): string => (server === 'local' ? `${THIS_HOST}’s server` : hostOf(server));

/**
 * What the connect sheet says for each `connect` error (spec, phase 7). An error this build
 * doesn't know reads as a bug and names itself.
 */
export function connectErrorText(error: string, slug: string, server: string): string {
  switch (error) {
    case 'bad_slug':
      return ADDON_SLUG_RULE;
    case 'exists':
      return `${entryName('actual', slug)} is already connected. Choose another name, or replace it.`;
    case 'login_refused':
      return 'The server didn’t accept that password.';
    case 'token_expired':
      return 'That session has ended. Sign in again.';
    case 'no_access':
      return 'This account can’t open that budget.';
    case 'encryption_password':
      return 'This budget is encrypted. Enter its encryption password.';
    case 'server_unreachable':
      return `Couldn’t reach ${serverHost(server)}. Check the address and that the server is running.`;
    case 'certificate_untrusted':
      return `Couldn’t verify the HTTPS certificate of ${serverHost(server)}. Check the address and the certificate.`;
    case 'timeout':
      return 'The server didn’t answer within 45 seconds. Try again.';
    default:
      return `Couldn’t connect the budget (${error}).`;
  }
}

/** Opens a budget's server, or this Mac's with `null`. Resolves to a line to show, or null. */
export function openActual(slug: string | null): Promise<string | null> {
  return lineFromIpc(() => window.electronAPI.addons.actual.open(slug), 'Couldn’t open Actual.');
}
