import React, { useEffect, useRef, useState } from 'react';
import type { InferenceChainEntry } from '../../../shared/types/inferenceChain';
import type { CirclesState } from '@boundary/circles/shared';
import { formatTokenCount } from '../../../shared/utils/format';
import { AppSwitchProgress } from '../AppSwitchProgress';
import { useAppSwitch } from '../../onboarding/appSwitch';
import {
  Avatar,
  offerProviders,
  CircleSharingPanel,
  personEntries,
  ProviderClaims,
  useSharingText,
  YourUsage,
} from '../circles';
import { entryKey, type ChainContext } from './entries';
import type { InferenceTab } from './inferenceNavigation';
import { ModelConnections } from './ModelConnections';
import { alsoAvailable, findModel, modelOptions, switchRefusal, type ModelFilter } from './models';
import { ModelPanel, ModelsTab } from './ModelsTab';
import { dryRun, removeEntry, replaceEntry, shownStack } from './stack';
import { buildRungs, EntryDetails, StackList } from './StackList';
import { useAppStack } from './useAppStack';
import { EVERY_SLOT, useListedModels } from './useListedModels';
import { poolContext, usePoolRankings, useConfidentialState } from './useConfidentialState';
import { FormError } from '@boundaryapp/ui/alert';
import { Button } from '@boundaryapp/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@boundaryapp/ui/tabs';
import './inference.css';
import { Checkbox } from '@boundaryapp/ui/checkbox';
import { THIS_HOST } from '../thisHost';

/** The tab a link asks for by name or by what it shows: the add sheet lives on Connections, a person on Sharing. */
function requestedTab(request: { person?: string; tab?: InferenceTab } | undefined, addProviderRequest: number): InferenceTab | null {
  if (addProviderRequest > 0) return 'connections';
  if (request?.person) return 'sharing';
  return request?.tab ?? null;
}

/**
 * Every model the user's Circles offer, by person, with what the user accepts from them (ADR 0043
 * §2). Adding one happens on the Models tab, where it's listed under the member's name (inference
 * stack spec decision 11).
 */
function FromYourCircles({
  circles,
  inStack,
  focused,
  onShow,
}: {
  circles: CirclesState;
  inStack: Set<string>;
  focused: string | undefined;
  onShow: (entry: InferenceChainEntry) => void;
}) {
  const people = [...offerProviders(circles)];
  if (people.length === 0) return <p className="wb-inf-note">Nobody in your Circles shares a model now.</p>;
  return (
    <div className="wb-inf-people">
      {people.map(([identity, name]) => {
        const offers = circles.snapshot.circles.flatMap((circle) =>
          circle.offers.filter((offer) => offer.identity === identity).map((offer) => ({ circle, offer }))
        );
        // Offline wins, as in the offer toasts: a paused provider who drops is just offline.
        const reach = offers.some(({ offer }) => offer.online && offer.available)
          ? 'Online'
          : offers.some(({ offer }) => offer.online)
            ? 'Not sharing now'
            : 'Offline';
        const where = [...new Set(offers.map(({ circle }) => circle.name))].join(', ');
        return (
          <section
            key={identity}
            id={`inference-person-${identity}`}
            className={`wb-inf-person${focused === identity ? ' is-focused' : ''}`}
            aria-label={name}
          >
            {personEntries(circles, identity).map((entry) => {
              const added = inStack.has(entryKey(entry));
              return (
                <div key={entryKey(entry)} className="wb-inf-person-head">
                  <Avatar name={name} seed={identity} />
                  <span className="wb-inf-row-text">
                    <b>
                      {name} · <span className="mono">{entry.modelId}</span>
                    </b>
                    <span>
                      Offered in {where} · {reach}
                    </span>
                  </span>
                  {added ? (
                    <span className="wb-inf-instack">In stack</span>
                  ) : (
                    <Button variant="secondary" block type="button" onClick={() => onShow(entry)}>
                      Show in Models
                    </Button>
                  )}
                </div>
              );
            })}
            <ProviderClaims identity={identity} name={name} circles={circles} />
            <YourUsage identity={identity} circles={circles} />
          </section>
        );
      })}
    </div>
  );
}

/**
 * Inference (ADR 0083, inference stack spec phases 2 and 4): the Chat stack a request falls
 * through on Stack, every model the user can add on Models, the accounts and servers that supply
 * models on Connections, and what this Mac shares and what the user's Circles offer on Sharing. A
 * stack row's or a model's details open in the inspector.
 */
export const InferenceScreen: React.FC<{
  /** What a link asked for: a person's row or a tab. `seq` changes on each request, even for the same one. */
  focusPerson?: { person?: string; tab?: InferenceTab; seq: number };
  /** Counts requests to open the Confidential providers add sheet; a new value opens it. */
  addProviderRequest?: number;
}> = ({ focusPerson, addProviderRequest = 0 }) => {
  const { status, circles, list, described, busy, error, notice, save } = useAppStack();
  const { appSwitch, error: switchError } = useAppSwitch();
  // During a switch the target shows first from the click, or the previous first while going back.
  const switchFirst = appSwitch ? (appSwitch.phase === 'reverting' ? appSwitch.previous : appSwitch.target) : null;
  const shown = shownStack(list, switchFirst);
  const locked = busy || appSwitch !== null;
  const [selected, setSelected] = useState<string | null>(null);
  const [selectedModel, setSelectedModel] = useState<string | null>(null);
  const [modelFilter, setModelFilter] = useState<ModelFilter>('all');
  const [modelQuery, setModelQuery] = useState('');
  const [privateProject, setPrivateProject] = useState(false);
  // What Run was asked, not its verdict: the verdict follows the rows as main's description arrives.
  const [asked, setAsked] = useState<Parameters<typeof dryRun>[1] | null>(null);
  const { person: focused, tab: asksTab } = focusPerson ?? {};
  const [tab, setTab] = useState<InferenceTab>(() => requestedTab(focusPerson, addProviderRequest) ?? 'stack');
  // A link that arrives while Inference is open moves to its tab; one seen already doesn't.
  const seen = useRef({ seq: focusPerson?.seq ?? 0, add: addProviderRequest });
  useEffect(() => {
    const was = seen.current;
    seen.current = { seq: focusPerson?.seq ?? 0, add: addProviderRequest };
    const next = requestedTab(
      focusPerson?.seq !== was.seq ? { person: focused, tab: asksTab } : undefined,
      addProviderRequest > was.add ? addProviderRequest : 0
    );
    if (next) {
      setTab(next);
      setSelected(null);
      setSelectedModel(null);
    }
  }, [focusPerson?.seq, focused, asksTab, addProviderRequest]);
  const go = (next: string) => {
    setTab(next as InferenceTab);
    // The inspector holds a stack row's or a model's details, which belong to their tab.
    if (next !== 'stack') setSelected(null);
    if (next !== 'models') setSelectedModel(null);
  };
  const showSources = () => go('connections');

  const ready = circles.status === 'running';
  const inCircle = ready && circles.snapshot.circles.length > 0;
  const sharing = useSharingText(circles);
  // A link to a person can land before Circles have loaded: Sharing shows once they have.
  const shownTab: InferenceTab = tab === 'sharing' && !inCircle ? 'stack' : tab;
  useEffect(() => {
    if (!focused || shownTab !== 'sharing') return;
    document.getElementById(`inference-person-${focused}`)?.scrollIntoView?.({ block: 'center' });
  }, [focused, focusPerson?.seq, shownTab]);
  const { state: confidential } = useConfidentialState();
  const poolModels = confidential?.enabled === true ? confidential.models.map((model) => model.id) : [];
  const rankings = usePoolRankings(confidential, poolModels, { privateProject: false });
  // Every configured slot's listing, so the Models tab names and prices slots not in the stack.
  const listed = useListedModels([...shown, ...EVERY_SLOT], status?.slots ?? {});
  const ctx: ChainContext = { slots: status?.slots ?? {}, circles, pools: poolContext(confidential, rankings), listed };

  const rungs = buildRungs(shown, ctx, described);
  const run = asked ? dryRun(rungs, asked) : null;
  const change = (next: InferenceChainEntry[]) => {
    setAsked(null);
    void save(next);
  };
  const chosen = shownTab === 'stack' ? (rungs.find((rung) => entryKey(rung.entry) === selected) ?? null) : null;
  const models = modelOptions(list, ctx);
  const chosenIndex = list.findIndex((entry) => entryKey(entry) === selected);
  const chosenModel = shownTab === 'models' ? findModel(models, selectedModel) : null;
  /** Open the Models tab at a model, clearing a filter or search that would hide it. */
  const showModel = (id: string) => {
    go('models');
    setModelFilter('all');
    setModelQuery('');
    setSelectedModel(id);
  };
  /** Add a route at the end of the stack (spec decision 7), then show its row. */
  const addRoute = (entry: InferenceChainEntry) => {
    change([...list, entry]);
    go('stack');
    setSelected(entryKey(entry));
  };
  const smallest = described?.contextLength;
  const contextOwner = rungs.find((rung) => rung.state?.contextLength === smallest && !rung.reason);

  return (
    <div className="wb-inf wb-reading">
      <div className="wb-inf-scroll">
        <div className="wb-inf-col">
          <h1 className="wb-inf-title">Inference</h1>
          <p className="wb-inf-lede">The models that answer your chats, tried in order, and where they come from.</p>

          <Tabs value={shownTab} onValueChange={go}>
            <TabsList aria-label="Inference sections" className="wb-inf-tabs">
              <TabsTrigger value="stack">Stack</TabsTrigger>
              <TabsTrigger value="models">Models</TabsTrigger>
              <TabsTrigger value="connections">Connections</TabsTrigger>
              {inCircle ? <TabsTrigger value="sharing">Sharing</TabsTrigger> : null}
            </TabsList>

            <TabsContent value="stack" keepMounted>
              {rungs.length === 0 ? (
                <div className="wb-inf-rows">
                  <div className="wb-inf-row">
                    <span className="wb-inf-row-text">
                      <b>Add your first model</b>
                      <span>Connect a model on {THIS_HOST} or OpenRouter, or add one a Circle shares.</span>
                    </span>
                    <Button variant="secondary" block type="button" onClick={showSources}>
                      Connect
                    </Button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="wb-inf-try">
                    <strong>Try a request</strong>
                    <label className="wb-inf-check">
                      <Checkbox
                        checked={privateProject}
                        onChange={(event) => setPrivateProject(event.target.checked)}
                      />
                      From a private project
                    </label>
                    <Button
                      variant="secondary"
                      block
                      type="button"
                      onClick={() => setAsked({ privateProject })}
                    >
                      Run
                    </Button>
                    <Button variant="primary" block type="button" disabled={locked} onClick={() => go('models')}>
                      Add model
                    </Button>
                    {run ? (
                      <p className={`wb-inf-verdict${run.answeredBy === null ? ' is-none' : ''}`} role="status">
                        {run.answeredBy === null
                          ? 'Nothing can answer. The chat stops and says why.'
                          : `Answered by ${rungs[run.answeredBy].row.name}.${run.answeredBy ? ` ${run.answeredBy} skipped.` : ''} Nothing was sent.`}
                      </p>
                    ) : null}
                  </div>

                  <StackList
                    list={list}
                    rungs={rungs}
                    circles={circles}
                    described={described}
                    locked={locked}
                    selected={selected}
                    onSelect={setSelected}
                    onChange={change}
                    onAdd={() => go('models')}
                    addRow={false}
                    showSources={showSources}
                    localNote={sharing.short}
                    steps={run?.steps}
                    afterRung={(index) =>
                      appSwitch && index === 0 ? <AppSwitchProgress appSwitch={appSwitch} /> : null
                    }
                  />
                  {smallest && rungs.length > 1 ? (
                    <p className="wb-inf-foot">
                      Replies are limited to {formatTokenCount(smallest)} of context
                      {contextOwner ? `, set by ${contextOwner.row.name}, the smallest here` : ''}.
                    </p>
                  ) : null}
                </>
              )}
            </TabsContent>

            <TabsContent value="models" keepMounted>
              <ModelsTab
                models={models}
                filter={modelFilter}
                query={modelQuery}
                onFilter={setModelFilter}
                onQuery={setModelQuery}
                selected={chosenModel?.id ?? null}
                onSelect={setSelectedModel}
              />
            </TabsContent>

            {/* Kept mounted, so a sign-in waiting on the browser or an open add sheet survives a tab switch. */}
            <TabsContent value="connections" keepMounted>
              <p className="wb-inf-note wb-inf-tab-note">
                Accounts and servers that supply models, grouped by who could read your prompts.
              </p>
              <ModelConnections addProviderRequest={addProviderRequest} />
            </TabsContent>

            {inCircle ? (
              <TabsContent value="sharing" keepMounted>
                {/* The panel carries its own Shared from this Mac heading. */}
                <CircleSharingPanel circles={circles} />
                <h2 className="wb-inf-sec">From your Circles</h2>
                <FromYourCircles
                  circles={circles}
                  inStack={new Set(list.map(entryKey))}
                  focused={focused}
                  onShow={(entry) => showModel(entry.modelId?.trim() ?? '')}
                />
              </TabsContent>
            ) : null}
          </Tabs>

          {/* A save can start on Stack or Models, so its answer shows on every tab. */}
          {(error ?? switchError) ? (
            <FormError className="mt-4.5 mb-0">{error ?? switchError}</FormError>
          ) : notice ? (
            <p className="wb-inf-note" role="status">
              {notice}
            </p>
          ) : null}
        </div>
      </div>

      {chosen ? (
        <EntryDetails
          key={selected}
          rung={chosen}
          circles={circles}
          canRemove={list.length > 1 && !locked}
          onRemove={() => {
            setSelected(null);
            change(removeEntry(list, chosenIndex));
          }}
          onClose={() => setSelected(null)}
          showSources={showSources}
          sharing={{ line: sharing.line, onChange: inCircle ? () => go('sharing') : null }}
          also={{
            // A switch's target drawn first isn't in the stored list yet, so it has nothing to swap.
            routes: chosenIndex < 0 ? [] : alsoAvailable(models, chosen.entry, ctx),
            refusal: (route) => switchRefusal(route, list, chosenIndex),
            locked,
            onSwitch: (entry) => {
              change(replaceEntry(list, chosenIndex, entry));
              setSelected(entryKey(entry));
            },
          }}
        />
      ) : null}

      {chosenModel ? (
        <ModelPanel
          key={selectedModel}
          model={chosenModel}
          locked={locked}
          onAdd={addRoute}
          onClose={() => setSelectedModel(null)}
        />
      ) : null}
    </div>
  );
};
