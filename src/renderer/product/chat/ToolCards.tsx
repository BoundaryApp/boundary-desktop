import React from 'react';
import type { HermesChatToolEvent } from '../../../shared/types/hermesChat';
import type { HermesProjectRecord } from '../../../shared/types/hermesProjectTypes';
import {
  formatToolCardMeta,
  toHostRelativePath,
  uniquePreserveOrder,
  type ProjectMountPaths,
} from '../../../shared/hermesToolPaths';
import { hostRunCommandOf, hostRunKeptOriginals, hostRunLabel } from '../../../shared/hostRunLabel';
import { THIS_HOST } from '../thisHost';
import { FileActions } from './MessageActions';
import { projectPathsOf } from './projectPaths';
import { keyLine, sharedToolSource } from '../addons/SharedServices';
import { useSharedServices } from '../addons/useSharedServices';

export type ToolCardState = HermesChatToolEvent & {
  collapsed?: boolean;
  /** Paths inside the active project's mount, relative to it: these can be revealed. */
  projectPaths?: string[];
};

/**
 * Adds a tool event to the live turn's cards. A later event for the same tool keeps the
 * paths, and their Reveal actions, of the earlier ones (`tool.complete` without `args` has
 * none). Main gives the `tool.generating` card an id no later event reuses, so it goes once
 * that tool runs or finishes.
 */
export function withToolEvent(
  cards: ToolCardState[],
  event: HermesChatToolEvent,
  containerPath?: ProjectMountPaths
): ToolCardState[] {
  const next: ToolCardState = {
    ...event,
    paths: uniquePreserveOrder((event.paths ?? []).map((p) => toHostRelativePath(p, containerPath))),
    projectPaths: projectPathsOf(event.paths ?? [], containerPath),
    collapsed: event.status === 'done',
  };
  const kept =
    event.status === 'generating'
      ? cards
      : cards.filter(
          (c) => c.toolId === event.toolId || c.status !== 'generating' || c.name !== event.name
        );
  const existing = kept.find((c) => c.toolId === event.toolId);
  if (!existing) return [...kept, next];
  return kept.map((c) =>
    c === existing
      ? {
          ...existing,
          ...next,
          // `tool.complete` may come without `args`; keep the ones `tool.start` brought.
          args: next.args ?? existing.args,
          paths: uniquePreserveOrder([...(existing.paths ?? []), ...(next.paths ?? [])]),
          projectPaths: uniquePreserveOrder([
            ...(existing.projectPaths ?? []),
            ...(next.projectPaths ?? []),
          ]),
          collapsed: event.status === 'done' ? true : (existing.collapsed ?? false),
        }
      : c
  );
}

/**
 * Gives finished cards with no paths the turn's context files (`rawPaths`, as the stack
 * reports them), with Reveal for those inside the project.
 */
export function withContextFiles(
  cards: ToolCardState[],
  rawPaths: string[],
  containerPath?: ProjectMountPaths
): ToolCardState[] {
  const paths = rawPaths.map((p) => toHostRelativePath(p, containerPath));
  if (paths.length === 0) return cards;
  const projectPaths = projectPathsOf(rawPaths, containerPath);
  return cards.map((card) =>
    card.status === 'done' && (!card.paths || card.paths.length === 0)
      ? {
          ...card,
          paths: uniquePreserveOrder([...(card.paths ?? []), ...paths]),
          projectPaths: uniquePreserveOrder([...(card.projectPaths ?? []), ...projectPaths]),
        }
      : card
  );
}

/** A file the agent touched: Reveal and Copy path on hover, when it maps to the host. */
const ToolPath: React.FC<{
  path: string;
  project: HermesProjectRecord | null;
  revealable: boolean;
  onNotice: (text: string) => void;
}> = ({ path, project, revealable, onNotice }) =>
  revealable && project ? (
    <li className="mono wb-tool-path">
      <span>{path}</span>
      <FileActions project={project} relativePath={path} onNotice={onNotice} />
    </li>
  ) : (
    <li className="mono" title={path}>
      {path}
    </li>
  );

/**
 * Whether to say Boundary kept the original: main marks the result of a `host_run` call that kept
 * originals with a fixed line (`hostRunKeptLine`), read from the tool's answer, `result` or
 * `summary`. A command that only reads, was refused, or ran read-only has no such line.
 */
function keptOriginal(card: ToolCardState, command: string | null): boolean {
  if (!command || card.status !== 'done') return false;
  return hostRunKeptOriginals(card.result ?? card.summary ?? '');
}

export const ToolCard: React.FC<{
  card: ToolCardState;
  onToggle: () => void;
  project?: HermesProjectRecord | null;
  onNotice?: (text: string) => void;
}> = ({ card, onToggle, project = null, onNotice = () => undefined }) => {
  const projectPaths = new Set(card.projectPaths ?? []);
  const row = (p: string) => (
    <ToolPath
      key={p}
      path={p}
      project={project}
      revealable={projectPaths.has(p)}
      onNotice={onNotice}
    />
  );
  // A command on this Mac gets Boundary's label for it, and its exact command when expanded.
  const hostCommand = hostRunCommandOf(card.name, card.args);
  const meta = formatToolCardMeta({
    name: card.name,
    status: card.status,
    turn: card.turn,
    maxTurns: card.maxTurns,
    label: hostCommand ? hostRunLabel(hostCommand, THIS_HOST) : undefined,
  });
  const running = card.status === 'running' || card.status === 'generating';
  const from = sharedToolSource(card.name, useSharedServices().offered);
  const paths = card.paths ?? [];
  const collapsed = card.collapsed !== false && !running;

  return (
    <div className="wb-tool" data-host-run={hostCommand ? '' : undefined}>
      <button type="button" onClick={onToggle} className="meta">
        {running ? <i className="wb-spin" aria-hidden /> : null}
        <span className="label" title={meta}>
          {meta}
        </span>
        {keptOriginal(card, hostCommand) ? <span className="kept">Kept original</span> : null}
        {card.durationSec != null && !running ? (
          <span className="dur">{card.durationSec.toFixed(1)}s</span>
        ) : null}
      </button>
      {from ? (
        <p className="from">
          {from.providerName}’s {from.name} · {from.circleName} · {keyLine(from)}
        </p>
      ) : null}
      {!collapsed ? (
        <div>
          {hostCommand ? <pre className="command mono">{hostCommand}</pre> : null}
          {card.summary ? <p className="summary">{card.summary}</p> : null}
          {paths.length > 0 ? <ul>{paths.map(row)}</ul> : null}
        </div>
      ) : paths.length > 0 ? (
        <ul>
          {paths.slice(0, 4).map(row)}
          {paths.length > 4 ? <li>+{paths.length - 4} more</li> : null}
        </ul>
      ) : null}
    </div>
  );
};
