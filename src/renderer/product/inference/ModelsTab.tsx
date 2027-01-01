import React, { useState } from 'react';
import type { InferenceChainEntry } from '../../../shared/types/inferenceChain';
import { Button } from '@boundaryapp/ui/button';
import { Chip } from '@boundaryapp/ui/chip';
import { ChipGroup } from '@boundaryapp/ui/chip-group';
import { ChoiceGroup } from '@boundaryapp/ui/choice-group';
import { ChoiceRow } from '@boundaryapp/ui/choice-row';
import { Input } from '@boundaryapp/ui/input';
import { Radio } from '@boundaryapp/ui/radio';
import { zoneName } from '../chat/composerZones';
import { filterModels, initialRoute, recommendedRoute, type ModelFilter, type ModelOption, type ModelRouteOption } from './models';
import { RoutePillView } from './StackList';
import { TURN_ESTIMATE_NOTE } from './stackRow';
import './inference.css';
import { THIS_HOST } from '../thisHost';

const FILTERS: { value: ModelFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'local', label: `On ${THIS_HOST}` },
  { value: 'confidential', label: 'Confidential' },
  { value: 'peer', label: 'Circles' },
  { value: 'cloud', label: 'Cloud' },
];

/** A route's pill with its cost of a turn after it. */
function RouteWithCost({ route }: { route: ModelRouteOption }) {
  return (
    <span className="wb-inf-model-route">
      <RoutePillView pill={route.row.pill} />
      {route.row.cost ? (
        <span className="wb-inf-cost" title={route.kind === 'local' ? undefined : TURN_ESTIMATE_NOTE}>
          {route.row.cost}
        </span>
      ) : null}
    </span>
  );
}

/**
 * Every model the user can add, once each, with a pill per route (inference stack spec decision
 * 6). Selecting one opens its panel, where the user picks a route and adds it.
 */
export function ModelsTab({
  models,
  filter,
  query,
  onFilter,
  onQuery,
  selected,
  onSelect,
}: {
  models: ModelOption[];
  filter: ModelFilter;
  query: string;
  onFilter: (filter: ModelFilter) => void;
  onQuery: (query: string) => void;
  selected: string | null;
  onSelect: (id: string) => void;
}) {
  const shown = filterModels(models, filter, query);
  return (
    <>
      <p className="wb-inf-note wb-inf-tab-note">
        Every model you can add. Connecting an account or joining a Circle adds models here and doesn’t change your
        stack.
      </p>
      <div className="wb-inf-models-tools">
        <Input
          type="search"
          size="sm"
          placeholder="Search models"
          aria-label="Search models"
          value={query}
          onChange={(event) => onQuery(event.target.value)}
        />
        <ChipGroup type="single" aria-label="Where it runs" value={filter} onValueChange={(value) => onFilter(value as ModelFilter)}>
          {FILTERS.map((option) => (
            <Chip key={option.value} value={option.value}>
              {option.label}
            </Chip>
          ))}
        </ChipGroup>
      </div>
      {shown.length === 0 ? (
        <p className="wb-inf-note">
          {models.length === 0
            ? 'No models yet. Connect one on the Connections tab, or join a Circle that shares one.'
            : 'No model matches. Connecting an account or joining a Circle adds more.'}
        </p>
      ) : (
        <ul className="wb-inf-rows" aria-label="Models you can add">
          {shown.map((model) => (
            <li key={model.id} className={`wb-inf-model${selected === model.id ? ' is-selected' : ''}`}>
              <button type="button" className="wb-inf-model-open" onClick={() => onSelect(model.id)}>
                <span className="wb-inf-row-text">
                  <b>{model.name}</b>
                  <span>{model.meta}</span>
                </span>
                <span className="wb-inf-model-routes">
                  {model.routes.map((route) => (
                    <RouteWithCost key={route.key} route={route} />
                  ))}
                </span>
              </button>
              {model.inStack ? <span className="wb-inf-instack">In stack</span> : null}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/** What a route choice says under its pill: who could read prompts, the cost, and why it can't serve yet. */
function RouteLines({ route }: { route: ModelRouteOption }) {
  return (
    <>
      <span>
        {zoneName(route.row.pill.zone)}. {route.row.pill.reason}
      </span>
      <span title={route.row.cost && route.kind !== 'local' ? TURN_ESTIMATE_NOTE : undefined}>
        {route.row.cost ?? 'No price known'}
      </span>
      {route.blocked || route.detail ? <span className="is-warn">{route.blocked ?? route.detail}</span> : null}
      {route.inStack ? <span>Already in your stack</span> : null}
    </>
  );
}

/**
 * A model's panel (spec decision 7): one choice per route, the most inward usable one selected
 * and marked, and Add to stack putting the chosen route at the end of the stack.
 */
export function ModelPanel({
  model,
  locked,
  onAdd,
  onClose,
}: {
  model: ModelOption;
  locked: boolean;
  onAdd: (entry: InferenceChainEntry) => void;
  onClose: () => void;
}) {
  const recommended = recommendedRoute(model);
  const [picked, setPicked] = useState(() => initialRoute(model).key);
  const route = model.routes.find((candidate) => candidate.key === picked) ?? initialRoute(model);
  const several = model.routes.length > 1;
  return (
    <aside className="wb-inf-side" aria-label="Model details">
      <div className="wb-inf-side-head">
        <h2>{model.name}</h2>
        <Button type="button" variant="quiet" size="icon-sm" aria-label="Close details" onClick={onClose}>
          ×
        </Button>
      </div>
      <p className="wb-inf-side-meta">{model.meta}</p>
      <p className="wb-inf-kick">{several ? 'Add it through' : 'Available through'}</p>
      {several ? (
        <ChoiceGroup kind="radio" aria-label="Route" className="wb-inf-routes">
          {model.routes.map((option) => (
            <ChoiceRow
              key={option.key}
              variant="card"
              control={
                <Radio
                  name={`inference-route-${model.id}`}
                  checked={option.key === route.key}
                  onChange={() => setPicked(option.key)}
                />
              }
              title={<RoutePillView pill={option.row.pill} />}
              // The panel is too narrow for the note to have a column of its own beside these lines.
              description={
                <>
                  {option === recommended ? <span className="wb-inf-best">Most private you can use</span> : null}
                  <RouteLines route={option} />
                </>
              }
            />
          ))}
        </ChoiceGroup>
      ) : (
        <div className="wb-inf-route-one">
          <RoutePillView pill={route.row.pill} />
          <RouteLines route={route} />
        </div>
      )}
      <p className="wb-inf-note">It goes to the end of your stack. Move it up with the arrows on its row.</p>
      <div className="wb-inf-bar">
        <Button
          variant="primary"
          block
          type="button"
          disabled={locked || route.inStack || route.blocked !== null}
          title={route.blocked ?? undefined}
          onClick={() => onAdd(route.entry)}
        >
          Add to stack
        </Button>
      </div>
    </aside>
  );
}
