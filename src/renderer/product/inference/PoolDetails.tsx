import React from 'react';
import { excludedFor, withExclusion, type ModelPrice, type TrustLevel } from '../../../shared/types/confidential';
import type { ConfidentialProviderView } from '../../../shared/types/confidentialState';
import { APP_NAME } from '../../../shared/buildIdentity';
import { CONFIDENTIAL_COPY, exclusionText, formatTurnCost, formatUsd } from './confidentialCopy';
import { poolSkip } from './entries';
import { LevelBadge } from './LevelBadge';
import { usePoolRankings, useConfidentialState } from './useConfidentialState';
import { Button } from '../../components/ui/button';
import { Switch } from '../../components/ui/switch';

/** A price per million tokens, as the prototype's pool panel shows it. */
function priceLine(price: ModelPrice, live: boolean): string {
  const cached = price.cachedInputPerM === null ? '' : ` · cached ${formatUsd(price.cachedInputPerM)}`;
  const source = live ? '' : ` · price from ${APP_NAME}’s list`;
  return `${formatUsd(price.inputPerM, 3)} in · ${formatUsd(price.outputPerM)} out per million${cached}${source}`;
}

/**
 * A confidential model's panel (inference stack spec decision 4, confidential inference spec
 * decisions 4–6): who serves it, cheapest first, with **next turn** on the provider a new chat
 * goes to; each added or listed provider that can't serve, with the first reason that applies;
 * and the rules every confidential model follows, read-only, changed on Connections. Each added
 * provider has a switch that excludes it for this model in Pool settings (inference stack spec
 * decision 15), so it applies wherever the model is used.
 */
export const PoolDetails: React.FC<{
  modelId: string;
  privateProject?: boolean;
  projectFloor?: TrustLevel;
  /** Opens Connections, where the rules are changed. */
  onShowConnections: () => void;
}> = ({ modelId, privateProject = false, projectFloor, onShowConnections }) => {
  const { state, setSettings } = useConfidentialState();
  const rankings = usePoolRankings(state, [modelId], { privateProject, ...(projectFloor ? { projectFloor } : {}) });
  if (state?.enabled !== true) return null;
  const { settings } = state;
  const model = state.models.find((candidate) => candidate.id === modelId);
  const ranking = modelId in rankings ? rankings[modelId] : undefined;
  const providerOf = (id: string): ConfidentialProviderView | undefined =>
    state.providers.find((provider) => provider.id === id);
  const floor = ranking?.floor ?? (privateProject ? (projectFloor ?? settings.privateFloor) : settings.chatFloor);
  // Main ranks cheapest first, ties going to the faster provider; a new chat goes to the first.
  const serving = ranking?.serving ?? [];
  const first = serving[0] ? providerOf(serving[0].providerId) : undefined;
  const modelName = model?.name ?? modelId;
  const excluded = excludedFor(settings, modelId);
  const setUsed = (providerId: string, used: boolean): void => {
    setSettings(withExclusion(settings, modelId, providerId, !used)).catch((): void => undefined);
  };
  /** The switch for an added provider; none for one that isn't added, which has nothing to exclude. */
  const useSwitch = (provider: ConfidentialProviderView | undefined): React.ReactNode =>
    provider?.added ? (
      <Switch
        checked={!excluded.includes(provider.id)}
        label={`Use ${provider.name} for ${modelName}`}
        onChange={(used) => setUsed(provider.id, used)}
      />
    ) : (
      <span />
    );
  const canExclude = state.providers.some((provider) => provider.added && provider.models.includes(modelId));

  return (
    <div className="wb-conf-pool">
      <p className="wb-inf-note">
        {modelName} · <span className="mono">{modelId}</span>
      </p>

      <p className="wb-inf-kick" id={`pool-serving-${modelId}`}>
        Who serves it
      </p>
      {ranking === undefined ? (
        <p className="wb-inf-note">Finding who serves it…</p>
      ) : serving.length === 0 ? (
        <p className="wb-inf-note" data-pool-none="">{poolSkip(modelId, { models: state.models, providers: state.providers, rankings }).text}.</p>
      ) : (
        <ol className="wb-conf-rank has-switch" aria-labelledby={`pool-serving-${modelId}`}>
          {serving.map((candidate, index) => {
            const provider = providerOf(candidate.providerId);
            const live = Boolean(provider?.live?.livePrices[modelId]);
            return (
              <li key={candidate.providerId}>
                {provider ? <LevelBadge level={provider.level} /> : <span />}
                <span className="wb-inf-row-text">
                  <b>
                    {provider?.name ?? candidate.providerId}
                    {index === 0 ? <span className="wb-conf-next"> · next turn</span> : null}
                  </b>
                  <span>
                    {provider ? `Level ${provider.level} · ` : ''}
                    {priceLine(candidate.price, live)}
                  </span>
                </span>
                <span className="wb-conf-cost">
                  {formatTurnCost(candidate.cost)}
                  <small>a turn</small>
                </span>
                {useSwitch(provider)}
              </li>
            );
          })}
        </ol>
      )}
      {settings.preferOneProvider && first ? (
        <p className="wb-conf-note">
          Prefer one provider is on. Chats stay on {first.name} unless it fails or another is more than{' '}
          {settings.preferThresholdPercent}% cheaper.
        </p>
      ) : null}
      <p className="wb-conf-note">{CONFIDENTIAL_COPY.turnNote}</p>
      {canExclude ? (
        <p className="wb-conf-note">
          Switching a provider off excludes it for {modelName} in every stack, project and chat. Pool settings in
          Connections lists what you’ve excluded.
        </p>
      ) : null}

      {ranking && ranking.excluded.length > 0 ? (
        <>
          <p className="wb-inf-kick" id={`pool-unused-${modelId}`}>
            Can’t serve it
          </p>
          <ol className="wb-conf-rank has-switch" aria-labelledby={`pool-unused-${modelId}`}>
            {ranking.excluded.map(({ providerId, reason }) => {
              const provider = providerOf(providerId);
              const precision = provider?.offers.find((offer) => offer.modelId === modelId)?.precision ?? null;
              return (
                <li key={providerId} className="is-out">
                  {provider ? <LevelBadge level={provider.level} /> : <span />}
                  <span className="wb-inf-row-text">
                    <b>{provider?.name ?? providerId}</b>
                    <span>
                      {exclusionText(reason, {
                        level: provider?.level ?? 'C',
                        floor: ranking.floor,
                        precision,
                        lowestPrecision: settings.lowestPrecision,
                      })}
                    </span>
                  </span>
                  <span />
                  {useSwitch(provider)}
                </li>
              );
            })}
          </ol>
        </>
      ) : null}

      <p className="wb-inf-kick">Rules every confidential model follows</p>
      <dl className="wb-inf-kv">
        <dt>Lowest level</dt>
        <dd>
          {floor} · {CONFIDENTIAL_COPY.levels[floor].short}
        </dd>
        <dt>Lowest precision</dt>
        <dd>
          {settings.lowestPrecision}
          {settings.allowUnstatedPrecision ? ', or not stated' : ''}
        </dd>
        <dt>Private projects</dt>
        <dd>
          {privateProject && projectFloor
            ? `Level ${projectFloor} or better in this project`
            : `Level ${settings.privateFloor} or better`}
        </dd>
      </dl>
      <Button variant="link" type="button" onClick={onShowConnections}>
        Change them in Connections
      </Button>
    </div>
  );
};
