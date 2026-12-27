import { DEFAULT_TURN_PROFILE, type ModelPrice, type TurnProfile } from './types/confidential';

/** USD for one turn. Cached tokens cost the input price when there's no cache discount. */
export function turnCost(price: ModelPrice, profile: TurnProfile = DEFAULT_TURN_PROFILE): number {
  const cachedTokens = profile.inputTokens * profile.cachedShare;
  const uncachedTokens = profile.inputTokens - cachedTokens;
  const cachedRate = price.cachedInputPerM ?? price.inputPerM;
  return (uncachedTokens * price.inputPerM + cachedTokens * cachedRate + profile.outputTokens * price.outputPerM) / 1e6;
}
