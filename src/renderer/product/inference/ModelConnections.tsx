import React, { useCallback, useEffect, useState } from 'react';
import type {
  DiscoveredLocalLlm,
  DiscoveredLocalLlmModel,
  InferenceSlotId,
  ListedModel,
  LlmSlotHealth,
  LlmSlotStatus,
} from '../../../shared/types/onboarding';
import { InfoTip } from '@boundaryapp/ui/info-tip';
import { ModelPicker } from '../../onboarding/ModelPicker';
import { takeInferenceStatus, useInferenceStatus } from '../../onboarding/inferenceStatus';
import { useAppSwitch } from '../../onboarding/appSwitch';
import {
  adoptLocalLlm,
  connectionFromCredentials,
  keepOrFirstModel,
  testSlot,
  useOAuthSignIn,
} from '../../onboarding/modelConnection';
import { cloudInferenceNotice, cloudKeyLimitTip } from '../cloudInferenceCopy';
import { CircleSharingLine, useCirclesState } from '../circles';
import { Callout, FormError, LoadingBlock } from '@boundaryapp/ui/alert';
import { CatalogProviderCard } from './CatalogProviderCard';
import { useSignupRuns } from './useSignupRuns';
import { ConfidentialProviders } from './ConfidentialProviders';
import { useConfidentialState } from './useConfidentialState';
import { PROVIDER_CATALOG, catalogEntry, catalogSlotId } from '../../../shared/providerCatalog';
import { localLlmLoadingNotice } from '../../../shared/localLlm';
import { RepliesAtOnceRow } from './RepliesAtOnce';
import { Button } from '@boundaryapp/ui/button';
import { useStackCapability } from '../stackCapabilities';
import type { StackOwnModel } from '../../../shared/types/stackLocation';
import { THIS_HOST } from '../thisHost';

/** The cards this screen draws itself. Catalog and confidential providers keep their own errors. */
type CardSlot = 'local' | 'openrouter';

/** What the last action in a card came to. `at` names the found model it was for, if any. */
interface CardFeedback {
  tone: 'ok' | 'bad';
  text: string;
  at?: string;
}

const foundModelKey = (endpoint: DiscoveredLocalLlm, model: DiscoveredLocalLlmModel) =>
  `${endpoint.runtime}:${endpoint.baseUrl}:${model.id}`;

/** A change to the app default saved while a reply runs (the result's `deferred`). */
const DEFERRED_NOTE = 'A reply is still running, so the assistant switches on your next message.';

function formatLastSeen(iso?: string): string | null {
  if (!iso) return null;
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return null;
  const minutes = Math.max(1, Math.round((Date.now() - then) / 60_000));
  if (minutes < 60) return `Last seen ${minutes} minute${minutes === 1 ? '' : 's'} ago.`;
  const hours = Math.round(minutes / 60);
  return `Last seen ${hours} hour${hours === 1 ? '' : 's'} ago.`;
}

function slotHealth(slot: LlmSlotStatus | undefined): LlmSlotHealth {
  return slot?.health ?? 'unknown';
}

function localPill(slot: LlmSlotStatus | undefined): { label: string; tone: string } {
  if (!slot) return { label: 'Not set', tone: '' };
  const health = slotHealth(slot);
  if (health === 'unreachable') return { label: 'Unreachable', tone: 'is-warn' };
  if (health === 'reachable') return { label: 'Reachable', tone: 'is-ok' };
  return { label: 'Connected', tone: 'is-ok' };
}

function openRouterPill(
  slot: LlmSlotStatus | undefined,
  keySaved: boolean
): { label: string; tone: string } {
  if (!slot) return { label: keySaved ? 'Disconnected' : 'Not set', tone: '' };
  const health = slotHealth(slot);
  if (health === 'unauthorized') return { label: 'Unauthorized', tone: 'is-bad' };
  if (health === 'reachable') return { label: 'Connected', tone: 'is-ok' };
  if (health === 'unreachable') return { label: 'Unreachable', tone: 'is-warn' };
  return { label: 'Connected', tone: 'is-ok' };
}

function dotClass(slot: LlmSlotStatus | undefined, kind: 'local' | 'openrouter'): string {
  if (!slot) return 'is-off';
  const health = slotHealth(slot);
  if (kind === 'local' && health === 'unreachable') return 'is-warn';
  if (kind === 'openrouter' && health === 'unauthorized') return 'is-bad';
  if (health === 'reachable' || slot.configured) return 'is-ok';
  return 'is-off';
}

/**
 * What the Local card says when the agent stack runs on another computer: a scan here finds
 * servers the stack can't reach, and with no model applied the stack uses its own `.env` model.
 */
function RemoteStackModelNote({
  ownModel,
  boundaryModel,
  localConnected,
}: {
  ownModel: StackOwnModel | null;
  boundaryModel: boolean;
  localConnected: boolean;
}) {
  const own = boundaryModel
    ? null
    : ownModel?.modelId
      ? `Until you connect a model here, it uses the one set up on that computer: ${ownModel.modelId}${
          ownModel.endpointUrl ? ` at ${ownModel.endpointUrl}` : ''
        }.`
      : 'Until you connect a model here, it uses the model set up on that computer, if any.';
  return (
    <div className="wb-inference-empty">
      <p>
        {localConnected
          ? 'Your agent runs on another computer, so it can’t reach this model on this one yet.'
          : 'Your agent runs on another computer, so it can’t reach Ollama or LM Studio on this one yet.'}
      </p>
      {own ? <p>{own}</p> : null}
    </div>
  );
}

/** A group of connections on the Connections tab, named for the zone its routes sit in (ADR 0081). */
function ConnectionGroup({ id, name, zone, children }: { id: string; name: string; zone: string; children: React.ReactNode }) {
  return (
    <section className="wb-inf-group" aria-labelledby={`inference-group-${id}`}>
      <h2 id={`inference-group-${id}`} className="wb-inf-group-head">
        {name} <span>· {zone}</span>
      </h2>
      <div className="wb-inference-cards">{children}</div>
    </section>
  );
}

/** Display name of a live sign-up for a provider other than `id`, if one is open. */
function openSignupElsewhere(
  runs: ReturnType<typeof useSignupRuns>,
  id: string
): string | undefined {
  for (const run of Object.values(runs)) {
    if (run && run.catalogId !== id && !run.connectedAt) return catalogEntry(run.catalogId)?.displayName;
  }
  return undefined;
}

/**
 * Where models come from, grouped by zone (inference stack spec decision 10): a runtime on this
 * Mac, the confidential providers, and OpenRouter with the catalog slots, each connected, tested,
 * given its model and disconnected here. Order and fallbacks are the stack's.
 */
export const ModelConnections: React.FC<{
  /** Passed to the Confidential providers card: a new value opens its add sheet. */
  addProviderRequest?: number;
}> = ({ addProviderRequest }) => {
  const [localModels, setLocalModels] = useState<ListedModel[]>([]);
  const [openRouterModels, setOpenRouterModels] = useState<ListedModel[]>([]);
  const [discovered, setDiscovered] = useState<DiscoveredLocalLlm[]>([]);
  const [selectedLocalModel, setSelectedLocalModel] = useState('');
  const [selectedOpenRouterModel, setSelectedOpenRouterModel] = useState('');
  const [working, setBusy] = useState(false);
  // The model an adoption is checking. The check loads a model that isn't loaded, which takes a while.
  const [adopting, setAdopting] = useState<DiscoveredLocalLlmModel | null>(null);
  const { appSwitch } = useAppSwitch();
  // A switch runs in main and outlives this screen, so it holds the buttons from its own state.
  const busy = working || appSwitch !== null;
  const circles = useCirclesState();
  // The Confidential group shows only while the confidential providers card does.
  const { state: confidential } = useConfidentialState();
  // `connecting` is true while main waits for the browser to return from OpenRouter sign-in.
  const {
    connecting: openRouterSigningIn,
    signIn: signInToOpenRouter,
    cancel: handleCancelOpenRouterSignIn,
  } = useOAuthSignIn('openrouter');
  const [cardFeedback, setCardFeedback] = useState<Partial<Record<CardSlot, CardFeedback>>>({});
  const showInCard = useCallback((slot: CardSlot, feedback: CardFeedback | undefined) => {
    setCardFeedback((current) => ({ ...current, [slot]: feedback }));
  }, []);
  // Save model feedback shows beside the picker, not with the card's other feedback.
  const [modelSaveFeedback, setModelSaveFeedback] = useState<{
    slot: CardSlot;
    tone: 'ok' | 'bad';
    text: string;
  } | null>(null);
  const { status, error: statusError } = useInferenceStatus();
  const loading = status === null;
  const signupRuns = useSignupRuns();
  // A stack on another computer can't reach a model server on this one until reverse forwards
  // (remote stack plan, phase 6), and answers with its own .env model while Boundary applies none.
  const stackReachesHere = useStackCapability('hostCallbacks');
  const [stackOwnModel, setStackOwnModel] = useState<StackOwnModel | null>(null);
  useEffect(() => {
    if (stackReachesHere) return;
    let live = true;
    void Promise.resolve()
      .then(() => window.electronAPI.assistantStack.getOwnModel())
      .then((model) => {
        if (live) setStackOwnModel(model);
      })
      .catch((): void => undefined);
    return () => {
      live = false;
    };
  }, [stackReachesHere]);

  // Follow the saved model when it changes (a save here, or setup), not on every probe answer,
  // so an unsaved pick stays put.
  const savedLocalModel = status?.slots.local?.modelId;
  const savedOpenRouterModel = status?.slots.openrouter?.modelId;
  useEffect(() => {
    if (savedLocalModel) setSelectedLocalModel(savedLocalModel);
  }, [savedLocalModel]);
  useEffect(() => {
    if (savedOpenRouterModel) setSelectedOpenRouterModel(savedOpenRouterModel);
  }, [savedOpenRouterModel]);

  const probe = useCallback(async (slot: InferenceSlotId) => {
    const result = await window.electronAPI.onboarding.probeSlotHealth({ slot });
    if (result.status) void takeInferenceStatus(result);
    return result;
  }, []);

  const refreshModels = useCallback(async (slot: CardSlot) => {
    const result = await window.electronAPI.onboarding.listConfiguredEndpointModels({ slot });
    if (!result.success) {
      showInCard(slot, { tone: 'bad', text: result.error ?? 'Unable to refresh models.' });
      return;
    }
    if (slot === 'local') {
      setLocalModels(result.models);
      setSelectedLocalModel((current) =>
        result.models.some((model) => model.id === current)
          ? current
          : result.models[0]?.id ?? current
      );
    } else {
      setOpenRouterModels(result.models);
      setSelectedOpenRouterModel((current) =>
        result.models.some((model) => model.id === current)
          ? current
          : result.models[0]?.id ?? current
      );
    }
  }, [showInCard]);

  useEffect(() => {
    if (!status) return;
    if (status.slots?.local) {
      void probe('local');
      void refreshModels('local');
    }
    if (status.slots?.openrouter) {
      void probe('openrouter');
      void refreshModels('openrouter');
    }
    for (const entry of PROVIDER_CATALOG) {
      if (status.slots?.[catalogSlotId(entry.id)]?.configured) void probe(catalogSlotId(entry.id));
    }
    // Probe once after the first status load.
  }, [
    status?.slots.local?.endpointUrl,
    status?.slots.openrouter?.endpointUrl,
    PROVIDER_CATALOG.map((entry) => status?.slots?.[catalogSlotId(entry.id)]?.endpointUrl ?? '').join('|'),
  ]);

  const handleScan = async () => {
    setBusy(true);
    showInCard('local', undefined);
    try {
      const result = await window.electronAPI.onboarding.discoverLocalLlms();
      if (!result.success) {
        showInCard('local', { tone: 'bad', text: result.error ?? 'Scan failed.' });
        return;
      }
      setDiscovered(result.endpoints);
      if (result.endpoints.length === 0) {
        showInCard('local', { tone: 'ok', text: 'No local runtime found. Start Ollama or LM Studio and scan again.' });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleAdoptLocal = async (endpoint: DiscoveredLocalLlm, model: DiscoveredLocalLlmModel) => {
    setBusy(true);
    setAdopting(model);
    showInCard('local', undefined);
    try {
      const result = await adoptLocalLlm(endpoint, model.id);
      if (!result.success) {
        showInCard('local', { tone: 'bad', text: result.error ?? 'Unable to use this local endpoint.', at: foundModelKey(endpoint, model) });
        return;
      }
      await takeInferenceStatus(result);
      setDiscovered([]);
      showInCard('local', {
        tone: 'ok',
        text: result.deferred
          ? `Local runtime connected. ${DEFERRED_NOTE}`
          : 'Local runtime connected. The assistant restarts if this is the app default.',
      });
    } finally {
      setAdopting(null);
      setBusy(false);
    }
  };

  const handleConnectOpenRouter = async () => {
    setBusy(true);
    showInCard('openrouter', undefined);
    try {
      const signedIn = await signInToOpenRouter();
      if (!signedIn || signedIn.kind === 'cancelled') return;
      if (signedIn.kind === 'failed') {
        showInCard('openrouter', { tone: 'bad', text: signedIn.error ?? 'OpenRouter sign-in failed.' });
        return;
      }
      const { credentials } = signedIn;
      const listed = await window.electronAPI.onboarding.listEndpointModels({
        baseUrl: credentials.endpointUrl,
        authScheme: credentials.authScheme,
        provider: credentials.providerId,
        extraHeaders: credentials.extraHeaders,
      });
      if (!listed.success) {
        showInCard('openrouter', { tone: 'bad', text: listed.error ?? 'Unable to load OpenRouter models.' });
        return;
      }
      const keep = selectedOpenRouterModel || status?.savedOpenRouterKey?.modelId;
      const modelId = keepOrFirstModel(listed.models, keep);
      if (!modelId) {
        showInCard('openrouter', { tone: 'bad', text: 'No models available after connect.' });
        return;
      }
      const saved = await window.electronAPI.onboarding.saveLlmConnection(
        connectionFromCredentials(credentials, modelId, { slot: 'openrouter' })
      );
      if (!saved.success) {
        showInCard('openrouter', { tone: 'bad', text: saved.error ?? 'Unable to save OpenRouter.' });
        return;
      }
      await takeInferenceStatus(saved);
      setOpenRouterModels(listed.models);
      setSelectedOpenRouterModel(modelId);
      showInCard('openrouter', {
        tone: 'ok',
        text: saved.deferred
          ? `OpenRouter connected. ${DEFERRED_NOTE}`
          : 'OpenRouter connected. The assistant restarts only if this is the app default.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveModel = async (slot: CardSlot, modelId: string) => {
    if (!modelId) return;
    setBusy(true);
    showInCard(slot, undefined);
    setModelSaveFeedback(null);
    try {
      const result = await window.electronAPI.onboarding.updateLlmModel({ slot, modelId });
      if (!result.success) {
        setModelSaveFeedback({
          slot,
          tone: 'bad',
          text: result.error ?? 'Unable to update model.',
        });
        return;
      }
      await takeInferenceStatus(result);
      setModelSaveFeedback({
        slot,
        tone: 'ok',
        text:
          status?.appDefault === slot
            ? 'Model saved. Chats using this provider switch on their next message.'
            : 'Model saved. Chats and projects set to this provider switch on their next message.',
      });
    } finally {
      setBusy(false);
    }
  };

  const renderCardFeedback = (slot: CardSlot, at?: string) => {
    const feedback = cardFeedback[slot];
    if (!feedback || feedback.at !== at) return null;
    return feedback.tone === 'bad' ? (
      <FormError className={at ? 'my-3' : 'mt-3 mb-0'}>{feedback.text}</FormError>
    ) : (
      <Callout size="sm" className="mt-3">
        <p>{feedback.text}</p>
      </Callout>
    );
  };

  const renderModelSaveFeedback = (slot: CardSlot) =>
    modelSaveFeedback?.slot === slot ? (
      <p
        role={modelSaveFeedback.tone === 'bad' ? 'alert' : 'status'}
        className={`wb-inference-note${modelSaveFeedback.tone === 'bad' ? ' is-bad' : ''}`}
      >
        {modelSaveFeedback.text}
      </p>
    ) : null;

  const selectModel = (slot: CardSlot, modelId: string) => {
    if (modelSaveFeedback?.slot === slot) setModelSaveFeedback(null);
    if (slot === 'local') setSelectedLocalModel(modelId);
    else setSelectedOpenRouterModel(modelId);
  };

  const handleTest = async (slot: CardSlot) => {
    setBusy(true);
    showInCard(slot, undefined);
    try {
      const result = await testSlot(slot);
      if (!result.success) {
        showInCard(slot, { tone: 'bad', text: result.error ?? 'Test message failed.' });
        return;
      }
      showInCard(slot, { tone: 'ok', text: result.content ?? 'ready' });
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = async (slot: CardSlot) => {
    setBusy(true);
    showInCard(slot, undefined);
    try {
      const result = await window.electronAPI.onboarding.clearLlmSlot({ slot });
      if (!result.success) {
        showInCard(slot, { tone: 'bad', text: result.error ?? 'Unable to disconnect.' });
        return;
      }
      await takeInferenceStatus(result);
      if (slot === 'local') {
        setLocalModels([]);
        setSelectedLocalModel('');
      } else {
        setOpenRouterModels([]);
        setSelectedOpenRouterModel('');
        showInCard(slot, { tone: 'ok', text: `OpenRouter disconnected. Its key stays saved on ${THIS_HOST} until you remove it.` });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleReconnectSavedKey = async () => {
    setBusy(true);
    showInCard('openrouter', undefined);
    try {
      const result = await window.electronAPI.onboarding.reconnectSavedOpenRouterKey();
      await takeInferenceStatus(result);
      if (!result.success) {
        showInCard('openrouter', { tone: 'bad', text: result.error ?? 'Unable to reconnect OpenRouter.' });
        return;
      }
      showInCard('openrouter', { tone: 'ok', text: 'OpenRouter reconnected with the saved key.' });
    } finally {
      setBusy(false);
    }
  };

  const handleForgetSavedKey = async () => {
    setBusy(true);
    showInCard('openrouter', undefined);
    try {
      const result = await window.electronAPI.onboarding.forgetSavedOpenRouterKey();
      await takeInferenceStatus(result);
      if (!result.success) {
        showInCard('openrouter', { tone: 'bad', text: result.error ?? 'Unable to remove the saved key.' });
        return;
      }
      showInCard('openrouter', { tone: 'ok', text: `Saved OpenRouter key removed from ${THIS_HOST}. It stays active at OpenRouter.` });
    } finally {
      setBusy(false);
    }
  };

  const local = status?.slots?.local;
  const openrouter = status?.slots?.openrouter;
  const infrastructure = status?.slots?.infrastructure;
  const localHealth = slotHealth(local);
  const openRouterHealth = slotHealth(openrouter);
  const localMeta = localPill(local);
  const savedOpenRouterKey = openrouter ? undefined : status?.savedOpenRouterKey;
  const openRouterMeta = openRouterPill(openrouter, Boolean(savedOpenRouterKey));

  return (
    <section className="wb-inf-connections" aria-label="Connections">
          {local && localHealth === 'unreachable' && (
            <Callout variant="warn" layout="row" size="sm" className="wb-inference-callout" role={undefined}>
              <p>
                {local.providerDisplayName ?? 'Local'} isn’t reachable
                {local.endpointUrl ? ` at ${local.endpointUrl}` : ''}.
              </p>
              <Button variant="secondary" type="button" onClick={() => void probe('local')}>
                Retry
              </Button>
            </Callout>
          )}
          {openrouter && openRouterHealth === 'unauthorized' && (
            <Callout variant="destructive" layout="row" size="sm" className="wb-inference-callout" role={undefined}>
              <p>OpenRouter no longer accepts the saved key.</p>
              <Button
                variant="secondary"
                type="button"
                onClick={() => void handleConnectOpenRouter()}
              >
                Sign in again
              </Button>
            </Callout>
          )}
          {openRouterSigningIn && (
            <Callout layout="row" size="sm" className="wb-inference-callout" role="status">
              <p>Waiting for OpenRouter sign-in to finish in your browser.</p>
              <Button variant="secondary" type="button" onClick={handleCancelOpenRouterSignIn}>
                Cancel
              </Button>
            </Callout>
          )}

          {loading ? (
            <LoadingBlock />
          ) : (
              <>
              <ConnectionGroup id="local" name={`On ${THIS_HOST}`} zone="inside">
                <article className="wb-inference-card">
                  <div className="hed">
                    <span className={`wb-inference-dot ${dotClass(local, 'local')}`} />
                    <h3>Local</h3>
                    <span className={`wb-inference-pill ${localMeta.tone}`}>{localMeta.label}</span>
                  </div>
                  {!stackReachesHere && (
                    <RemoteStackModelNote
                      ownModel={stackOwnModel}
                      boundaryModel={Boolean(status?.configured)}
                      localConnected={Boolean(local)}
                    />
                  )}
                  {!local && !stackReachesHere ? null : !local ? (
                    <div className="wb-inference-empty">
                      <p>Finds Ollama and LM Studio on this computer.</p>
                      <div className="wb-inference-actions">
                        <Button
                          variant={openrouter ? 'secondary' : 'primary'}
                          type="button"
                          disabled={busy}
                          onClick={() => void handleScan()}
                        >
                          Scan this machine
                        </Button>
                      </div>
                      {renderCardFeedback('local')}
                      {discovered.map((endpoint) => (
                        <div key={`${endpoint.runtime}:${endpoint.baseUrl}`} className="mt-3">
                          <p>
                            {endpoint.displayName} · <span className="mono">{endpoint.baseUrl}</span>
                          </p>
                          {endpoint.models.map((model) => (
                            <React.Fragment key={model.id}>
                              <Button
                                variant="secondary"
                                type="button"
                                disabled={busy}
                                title={model.id}
                                className="max-w-full"
                                onClick={() => void handleAdoptLocal(endpoint, model)}
                              >
                                <span className="truncate">
                                  Use {model.id}
                                  {model.loaded ? ' (loaded)' : ' (not loaded)'}
                                </span>
                              </Button>
                              {renderCardFeedback('local', foundModelKey(endpoint, model))}
                            </React.Fragment>
                          ))}
                        </div>
                      ))}
                      {adopting && !adopting.loaded && (
                        <p role="status" className="mt-2">
                          {localLlmLoadingNotice(adopting.id)}
                        </p>
                      )}
                    </div>
                  ) : (
                    <>
                      <dl>
                        <div className="wb-inference-meta">
                          <dt>Runtime</dt>
                          <dd>{local.providerDisplayName ?? local.provider ?? 'Local'}</dd>
                        </div>
                        <div className="wb-inference-meta">
                          <dt>Endpoint</dt>
                          <dd className="mono">{local.endpointUrl}</dd>
                        </div>
                        <div className="wb-inference-meta">
                          <dt>Selected</dt>
                          <dd>{local.modelId ?? 'None'}</dd>
                        </div>
                        {localHealth !== 'unreachable' ? (
                          <RepliesAtOnceRow endpointUrl={local.endpointUrl} modelId={local.modelId} />
                        ) : null}
                      </dl>
                      {localHealth === 'unreachable' && (
                        <p className="wb-inference-empty" style={{ marginTop: 10 }}>
                          {formatLastSeen(local.lastSeenAt) ?? 'Models stay listed from the last successful scan.'}
                        </p>
                      )}
                      {local.capabilities?.modelChangePolicy === 'selectable' && localHealth !== 'unreachable' && (
                        <div className="mt-3">
                          <ModelPicker
                            models={
                              localModels.length > 0
                                ? localModels
                                : local.modelId
                                  ? [{ id: local.modelId }]
                                  : []
                            }
                            selectedModelId={selectedLocalModel}
                            onSelect={(modelId) => selectModel('local', modelId)}
                            onRefresh={() => void refreshModels('local')}
                            label="Local model"
                          />
                          <div className="wb-inference-actions">
                            <Button
                              variant="secondary"
                              type="button"
                              disabled={busy || selectedLocalModel === local.modelId}
                              onClick={() => void handleSaveModel('local', selectedLocalModel)}
                            >
                              Save model
                            </Button>
                          </div>
                          {renderModelSaveFeedback('local')}
                        </div>
                      )}
                      <div className="wb-inference-actions">
                        {localHealth === 'unreachable' ? (
                          <Button
                            variant="secondary"
                            type="button"
                            disabled={busy}
                            onClick={() => void probe('local')}
                          >
                            Retry
                          </Button>
                        ) : (
                          <Button
                            variant="secondary"
                            type="button"
                            disabled={busy}
                            onClick={() => void handleTest('local')}
                          >
                            Test
                          </Button>
                        )}
                        <Button
                          variant="secondary"
                          type="button"
                          disabled={busy}
                          onClick={() => void handleDisconnect('local')}
                        >
                          Disconnect
                        </Button>
                      </div>
                      {renderCardFeedback('local')}
                      <CircleSharingLine circles={circles} />
                    </>
                  )}
                </article>
              </ConnectionGroup>

              {confidential && confidential.enabled !== false ? (
                <ConnectionGroup
                  id="confidential"
                  name="Confidential"
                  zone="inside at level A, at the edge at level B, outside at level C"
                >
                  <ConfidentialProviders addRequest={addProviderRequest} />
                </ConnectionGroup>
              ) : null}

              <ConnectionGroup id="cloud" name="Cloud" zone="outside: the provider can read prompts">
                <article className="wb-inference-card">
                  <div className="hed">
                    <span className={`wb-inference-dot ${dotClass(openrouter, 'openrouter')}`} />
                    <h3>OpenRouter</h3>
                    {openrouter ? (
                      <InfoTip label="OpenRouter">
                        <p>{cloudInferenceNotice('OpenRouter')}</p>
                        <p>{cloudKeyLimitTip('OpenRouter')}</p>
                      </InfoTip>
                    ) : null}
                    <span className={`wb-inference-pill ${openRouterMeta.tone}`}>
                      {openRouterMeta.label}
                    </span>
                  </div>
                  {!openrouter ? (
                    <div className="wb-inference-empty">
                      {savedOpenRouterKey ? (
                        <p>
                          Disconnected. Your key
                          {savedOpenRouterKey.preview ? ` (${savedOpenRouterKey.preview})` : ''} is saved
                          on {THIS_HOST} and unused until you reconnect.
                        </p>
                      ) : null}
                      <p className="wb-inference-cloud">{cloudInferenceNotice('OpenRouter')}</p>
                      <div className="wb-inference-actions">
                        {savedOpenRouterKey ? (
                          <>
                            <Button
                              variant="primary"
                              type="button"
                              disabled={busy}
                              onClick={() => void handleReconnectSavedKey()}
                            >
                              Reconnect
                            </Button>
                            <Button
                              variant="secondary"
                              type="button"
                              disabled={busy}
                              onClick={() => void handleConnectOpenRouter()}
                            >
                              Sign in again
                            </Button>
                            <Button
                              variant="secondary"
                              type="button"
                              disabled={busy}
                              onClick={() => void handleForgetSavedKey()}
                            >
                              Remove saved key
                            </Button>
                          </>
                        ) : (
                          <Button
                            variant={local ? 'secondary' : 'primary'}
                            type="button"
                            disabled={busy}
                            onClick={() => void handleConnectOpenRouter()}
                          >
                            Connect OpenRouter
                          </Button>
                        )}
                      </div>
                    </div>
                  ) : (
                    <>
                      <dl>
                        <div className="wb-inference-meta">
                          <dt>Key</dt>
                          <dd className="mono">{openrouter.apiKey?.preview ?? 'stored'}</dd>
                        </div>
                        <div className="wb-inference-meta">
                          <dt>Selected</dt>
                          <dd>{openrouter.modelId ?? 'None'}</dd>
                        </div>
                      </dl>
                      {openRouterHealth === 'unauthorized' && (
                        <p className="wb-inference-empty" style={{ marginTop: 10 }}>
                          Model list is from the last successful refresh. Sends will fail until reconnect.
                        </p>
                      )}
                      {openrouter.capabilities?.modelChangePolicy === 'selectable' &&
                        openRouterHealth !== 'unauthorized' && (
                          <div className="mt-3">
                            <ModelPicker
                              models={
                                openRouterModels.length > 0
                                  ? openRouterModels
                                  : openrouter.modelId
                                    ? [{ id: openrouter.modelId }]
                                    : []
                              }
                              selectedModelId={selectedOpenRouterModel}
                              onSelect={(modelId) => selectModel('openrouter', modelId)}
                              onRefresh={() => void refreshModels('openrouter')}
                              label="OpenRouter model"
                              filterable
                              savedModelId={openrouter.modelId ?? ''}
                              summaryAction={
                                selectedOpenRouterModel !== openrouter.modelId ||
                                modelSaveFeedback?.slot === 'openrouter' ? (
                                  <>
                                    {selectedOpenRouterModel !== openrouter.modelId && (
                                      <Button
                                        variant="primary"
                                        type="button"
                                        disabled={busy}
                                        onClick={() =>
                                          void handleSaveModel('openrouter', selectedOpenRouterModel)
                                        }
                                      >
                                        {busy ? 'Checking model…' : 'Save model'}
                                      </Button>
                                    )}
                                    {renderModelSaveFeedback('openrouter')}
                                  </>
                                ) : null
                              }
                            />
                          </div>
                        )}
                      <div className="wb-inference-actions">
                        {openRouterHealth === 'unauthorized' ? (
                          <Button
                            variant="primary"
                            type="button"
                            disabled={busy}
                            onClick={() => void handleConnectOpenRouter()}
                          >
                            Reconnect OpenRouter
                          </Button>
                        ) : (
                          <>
                            <Button
                              variant="secondary"
                              type="button"
                              disabled={busy}
                              onClick={() => void handleTest('openrouter')}
                            >
                              Test
                            </Button>
                            <Button
                              variant="secondary"
                              type="button"
                              disabled={busy}
                              onClick={() => void handleConnectOpenRouter()}
                            >
                              Reconnect
                            </Button>
                          </>
                        )}
                        <Button
                          variant="secondary"
                          type="button"
                          disabled={busy}
                          onClick={() => void handleDisconnect('openrouter')}
                        >
                          Disconnect
                        </Button>
                      </div>
                    </>
                  )}
                  {renderCardFeedback('openrouter')}
                </article>

                {PROVIDER_CATALOG.map((entry) => (
                  <CatalogProviderCard
                    key={entry.id}
                    entry={entry}
                    run={signupRuns[entry.id]}
                    givesUp={openSignupElsewhere(signupRuns, entry.id)}
                    status={status?.slots?.[catalogSlotId(entry.id)]}
                    isDefault={status?.appDefault === catalogSlotId(entry.id)}
                  />
                ))}
              </ConnectionGroup>
              </>
          )}
                {status?.appDefault === 'infrastructure' && infrastructure && (
                  <p className="wb-inference-note">
                    Assistant is using your existing {infrastructure.providerDisplayName ?? 'GPU'}{' '}
                    endpoint.
                  </p>
                )}
          {statusError && (
            <Callout variant="destructive" layout="row" size="sm" className="wb-inference-callout is-after" role={undefined}>
              <p>{statusError}</p>
            </Callout>
          )}
    </section>
  );
};
