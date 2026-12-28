import type { ConfidentialProviderView } from '../../../shared/types/confidentialState';
import { CONFIDENTIAL_COPY } from './confidentialCopy';

/** Under this many dollars a ready provider shows Low balance. */
const LOW_BALANCE_USD = 5;

/** What an added provider's card says about it now. */
export function providerStatus(provider: ConfidentialProviderView): { label: string; tone: string } {
  if (provider.problem) {
    const problem = CONFIDENTIAL_COPY.problem(provider.problem, provider.name, provider.live?.rateLimitedUntil ?? null, provider.live?.unpinned);
    return { label: problem.label, tone: problem.tone === 'bad' ? 'is-bad' : 'is-warn' };
  }
  // Every Boundary chat sends tools, so a provider whose tool test failed serves none of them.
  if (provider.live?.toolsWork === false) return { label: 'No agent chats', tone: 'is-warn' };
  const balance = provider.live?.balance;
  if (balance !== null && balance !== undefined && balance < LOW_BALANCE_USD) return { label: 'Low balance', tone: 'is-warn' };
  return { label: CONFIDENTIAL_COPY.ready, tone: 'is-ok' };
}
