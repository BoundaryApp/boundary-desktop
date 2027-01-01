import React from 'react';
import type { HermesChatPhase } from '../../../shared/types/hermesChat';
import type { HermesProjectRecord } from '../../../shared/types/hermesProjectTypes';
import type { formatTurnStatsLine } from '../../../shared/hermesToolPaths';
import type { CodingProgressEvent } from '../../../shared/types/codingProgress';
import { CodingProgressPanel } from './CodingProgressPanel';
import { SetupOfferCard } from './SetupOfferCard';
import { clearSetupOffer } from './setupOffers';
import { ToolCard, type ToolCardState } from './ToolCards';

/** After the transcript: the live turn's phase line and tool cards, a setup offer, the turn's stats. */
export const LiveTurnView: React.FC<{
  phase: HermesChatPhase;
  phaseLine: string;
  toolCards: ToolCardState[];
  onToggleTool: (toolId: string) => void;
  /** The turn's coding tasks. Each sits under its card, or on its own when that isn't drawn. */
  codingTasks: CodingProgressEvent[];
  project: HermesProjectRecord | null;
  onNotice: (text: string) => void;
  /** The chat a setup offer was made in, or null for none. */
  setupOfferChatId: string | null;
  statsRows: ReturnType<typeof formatTurnStatsLine>;
  /** While the send is held: the line that says so, with Run now and Cancel. */
  heldLine?: React.ReactNode;
}> = ({ phase, phaseLine, toolCards, onToggleTool, codingTasks, project, onNotice, setupOfferChatId, statsRows, heldLine }) => {
  const panel = (task: CodingProgressEvent) => (
    <div key={`task:${task.taskId}`} className="wb-tool">
      <CodingProgressPanel task={task} onNotice={onNotice} />
    </div>
  );
  return (
    <>
      {heldLine}
      {phase === 'preparing' || phase === 'restarting' ? (
        <div className="wb-msg">
          <div className="wb-phase-line">
            <i className="wb-spin" aria-hidden />
            {phaseLine || 'Preparing…'}
          </div>
        </div>
      ) : null}

      {toolCards.length > 0 || codingTasks.length > 0 ? (
        <div className="wb-msg" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {/* One keyed list, so a panel that moves to a newer card keeps its open Output. */}
          {[
            ...toolCards.flatMap((card) => [
              <ToolCard
                project={project}
                onNotice={onNotice}
                key={`card:${card.toolId}`}
                card={card}
                onToggle={() => onToggleTool(card.toolId)}
              />,
              ...codingTasks.filter((task) => task.toolId === card.toolId).map(panel),
            ]),
            ...codingTasks.filter((task) => !toolCards.some((card) => card.toolId === task.toolId)).map(panel),
          ]}
        </div>
      ) : null}

      {setupOfferChatId ? (
        <div className="wb-msg">
          <SetupOfferCard onDismiss={() => clearSetupOffer(setupOfferChatId)} />
        </div>
      ) : null}

      {statsRows.length > 0 ? (
        <div className="wb-msg">
          <div className="wb-stats">
            {statsRows.map((row) => (
              <div key={row.label}>
                <b>{row.value}</b>
                {row.label}
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </>
  );
};
